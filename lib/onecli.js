// One-shot OneCLI client setup (Hive).
//
// OneCLI identifies each client ("agent") by an access token that the client
// presents as its proxy password. The dashboard never displays that token; a
// program fetches it through OneCLI's API, authenticated with the project's
// personal API key (the same two calls NanoClaw's OneCLI adapter makes):
//
//   POST /v1/agents                       {name, identifier}  (409 = already exists)
//   GET  /v1/container-config?agent=<id>  -> {env: {HTTPS_PROXY, ...}, caCertificate, ...}
//
// This runs once, at setup. The API key is used for those two calls and then
// dropped; it is never written anywhere. What is stored is the agent token (in
// a 0600 env file, as HTTPS_PROXY) and the proxy's CA certificate. The API key
// can manage every agent and secret, so the running router must never hold it.
//
// Nothing here prints or logs the API key or the token; error messages carry
// only the HTTP status.
import fs from "node:fs";
import path from "node:path";

export class OneCliError extends Error {}

const BAD_VALUE_CHARS = /[\s"'\\$`]/; // would need quoting in a systemd env file

function baseOf(url) {
  let u;
  try { u = new URL(url); } catch { throw new OneCliError(`not a valid URL: ${url}`); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new OneCliError("OneCLI URL must be http or https");
  if (u.username || u.password) throw new OneCliError("put no credentials in the OneCLI URL");
  return u.origin + u.pathname.replace(/\/+$/, "");
}

async function call(fetchImpl, method, url, apiKey, body) {
  let res;
  try {
    res = await fetchImpl(url, {
      method,
      redirect: "error", // never forward the API key to another origin
      headers: { authorization: `Bearer ${apiKey}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    throw new OneCliError(`could not reach OneCLI at ${new URL(url).origin}: ${e.cause?.code || e.message}`);
  }
  return res;
}

/** Create the agent if it is missing; returns true when created, false when it already existed. */
export async function ensureAgent({ url, apiKey, name, identifier, fetchImpl = fetch }) {
  const res = await call(fetchImpl, "POST", `${baseOf(url)}/v1/agents`, apiKey, { name, identifier });
  if (res.status === 409) return false;
  if (res.status === 401 || res.status === 403) throw new OneCliError(`OneCLI refused the API key (HTTP ${res.status})`);
  if (!res.ok) throw new OneCliError(`OneCLI returned HTTP ${res.status} creating agent "${identifier}"`);
  return true;
}

export async function getContainerConfig({ url, apiKey, identifier, fetchImpl = fetch }) {
  const res = await call(fetchImpl, "GET", `${baseOf(url)}/v1/container-config?agent=${encodeURIComponent(identifier)}`, apiKey);
  if (res.status === 401 || res.status === 403) throw new OneCliError(`OneCLI refused the API key (HTTP ${res.status})`);
  if (res.status === 404) throw new OneCliError(`OneCLI has no agent "${identifier}"`);
  if (!res.ok) throw new OneCliError(`OneCLI returned HTTP ${res.status} for the container config`);
  try { return await res.json(); } catch { throw new OneCliError("OneCLI returned a container config that is not JSON"); }
}

/**
 * Build the proxy URL this host should use from the config OneCLI hands to
 * containers. OneCLI addresses the gateway as seen from a container
 * (host.docker.internal); here the router runs on the host, so only the
 * credentials are taken and the address is the one given in `proxy`.
 */
export function proxyUrlFrom(config, proxy) {
  if (!/^[A-Za-z0-9.-]+:\d{1,5}$/.test(proxy || "")) throw new OneCliError('--proxy must be host:port, e.g. 127.0.0.1:10255');
  const raw = config?.env?.HTTPS_PROXY || config?.env?.https_proxy;
  if (!raw) throw new OneCliError("OneCLI's container config has no HTTPS_PROXY");
  let u;
  try { u = new URL(raw); } catch { throw new OneCliError("OneCLI's HTTPS_PROXY is not a URL"); }
  if (!u.password) throw new OneCliError("OneCLI's HTTPS_PROXY carries no access token");
  const user = u.username || "x";
  if (BAD_VALUE_CHARS.test(user) || BAD_VALUE_CHARS.test(u.password)) throw new OneCliError("the access token has characters this env file cannot hold safely");
  return `http://${user}:${u.password}@${proxy}`;
}

function writeAtomic(file, text, mode) {
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = fs.openSync(tmp, "w", mode);
  try { fs.writeFileSync(fd, text); } finally { fs.closeSync(fd); }
  fs.chmodSync(tmp, mode); // the mode passed to open is masked by umask
  fs.renameSync(tmp, file);
}

/**
 * Ensure the agent, fetch its config, and write the proxy env file (0600) and
 * the CA certificate (0644). Returns {created, envFile, caFile}; never the token.
 */
export async function onecliSetup({ url, apiKey, identifier, name, proxy, envFile, caFile, fetchImpl = fetch }) {
  if (!apiKey) throw new OneCliError("no API key given");
  if (!identifier) throw new OneCliError("--agent is required");
  if (!path.isAbsolute(envFile || "") || !path.isAbsolute(caFile || "")) throw new OneCliError("--env-out and --ca-out must be absolute paths");
  if (BAD_VALUE_CHARS.test(caFile)) throw new OneCliError("--ca-out contains characters this env file cannot hold safely");
  const created = await ensureAgent({ url, apiKey, name: name || identifier, identifier, fetchImpl });
  const config = await getContainerConfig({ url, apiKey, identifier, fetchImpl });
  const proxyUrl = proxyUrlFrom(config, proxy);
  const ca = config.caCertificate;
  if (typeof ca !== "string" || !ca.includes("-----BEGIN CERTIFICATE-----")) throw new OneCliError("OneCLI's container config has no CA certificate");
  // CA first: if the env file is written, the file it points to already exists.
  writeAtomic(caFile, ca.endsWith("\n") ? ca : ca + "\n", 0o644);
  writeAtomic(envFile,
    "# Written by `prefixrouter onecli-setup`. Secret (agent access token): mode 0600, never share.\n" +
    `HTTPS_PROXY=${proxyUrl}\n` +
    `NODE_EXTRA_CA_CERTS=${caFile}\n`, 0o600);
  return { created, envFile, caFile };
}

/** Read a secret from stdin: silently from a terminal, or the whole pipe otherwise. */
export async function readSecret(prompt) {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    let data = "";
    for await (const chunk of stdin) data += chunk;
    return data.trim();
  }
  process.stderr.write(prompt);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");
  return await new Promise((resolve) => {
    let value = "";
    stdin.on("data", function onData(ch) {
      for (const c of ch) {
        if (c === "\r" || c === "\n" || c === "\u0004") {
          stdin.setRawMode(false); stdin.pause(); stdin.off("data", onData);
          process.stderr.write("\n");
          return resolve(value.trim());
        }
        if (c === "\u0003") { stdin.setRawMode(false); process.stderr.write("\n"); process.exit(130); }
        if (c === "\u007f" || c === "\b") value = value.slice(0, -1);
        else value += c;
      }
    });
  });
}
