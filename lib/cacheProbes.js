// Cache-liveness probes for /cache-status. A probe answers "is the prompt cache this session
// built on this model still warm?" as "live", "expired" or "unknown" ("couldn't tell"), and is
// picked per rule (`cacheProbe`), else per endpoint (`cacheProbe`), else "ttl".
//
//   ttl             time since our last send <= the endpoint's cacheTtlMs. Right for hosted
//                   providers, whose caches expire on a timer.
//   ollama-ps       local Ollama keeps its cache while the model stays loaded: live = we sent
//                   this model in this session AND GET /api/ps still lists it, with a future
//                   expires_at (its keep-alive unload time). :cloud models aren't local, so
//                   they return "unknown" and fall back to ttl.
//   lmstudio-state  same idea using GET /api/v0/models `state: "loaded"`.
//
// Neither local server exposes real cache contents (no llama.cpp /slots), so "loaded" is a
// proxy: another session could still have overwritten our slot. A probe that can't reach its
// server or recognize the model says "unknown", and the caller falls back to ttl.
//
// ctx: { endpoint (config object), upModel, lastSent (ms of our last send, or undefined), ttlMs }

const PROBE_TIMEOUT_MS = 2000;

const ttl = ({ lastSent, ttlMs }) => (lastSent !== undefined && Date.now() - lastSent <= ttlMs ? "live" : "expired");

async function getJson(endpoint, path) {
  try {
    const res = await fetch(new URL(path, endpoint.target), { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

const bare = (name) => String(name).replace(/:latest$/, ""); // "llama3" and "llama3:latest" are one model

async function ollamaPs({ endpoint, upModel, lastSent }) {
  if (/[:-]cloud$/.test(upModel)) return "unknown";
  if (lastSent === undefined) return "expired"; // nothing of ours can be cached
  const ps = await getJson(endpoint, "/api/ps");
  if (!ps?.models) return "unknown";
  const m = ps.models.find((x) => bare(x.model ?? x.name) === bare(upModel));
  if (!m) return "expired"; // unloaded: idle keep-alive ran out, or evicted to load something else
  const expires = Date.parse(m.expires_at);
  return Number.isNaN(expires) || expires > Date.now() ? "live" : "expired";
}

async function lmstudioState({ endpoint, upModel, lastSent }) {
  if (lastSent === undefined) return "expired";
  const list = await getJson(endpoint, "/api/v0/models");
  if (!list?.data) return "unknown";
  const m = list.data.find((x) => x.id === upModel);
  if (!m) return "unknown"; // id mismatch: don't guess
  return m.state === "loaded" ? "live" : "expired";
}

export const probes = { ttl, "ollama-ps": ollamaPs, "lmstudio-state": lmstudioState };

const warned = new Set();

// Resolves to { probe, cache }: `probe` is the one that actually answered (so a fallback to
// ttl shows up in the response).
export async function checkCache({ probe = "ttl", ...ctx }) {
  let name = probe;
  if (!probes[name]) {
    if (!warned.has(name)) { warned.add(name); console.error(`unknown cacheProbe "${name}", using ttl`); }
    name = "ttl";
  }
  let cache = await probes[name](ctx);
  if (cache === "unknown") { name = "ttl"; cache = ttl(ctx); }
  return { probe: name, cache };
}
