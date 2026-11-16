// Per-deployment token authentication (Hive). Off by default so `main` behaviour
// is unchanged; turn on with config.json  "auth": { "mode": "token" }.
//
// A caller proves which deployment it is by sending its token in the
// `x-prefixrouter-token` header (never `authorization` / `x-api-key`, which are
// the caller's own provider credentials and are passed upstream in some modes).
// The token authenticates the DEPLOYMENT (its trusted egress gateway), not the
// agent: agent containers must never hold it. The router derives tenantId /
// deploymentId from the token's record, never from caller-supplied headers.
//
// Token format:  prt1.<id>.<secret>   (id is public, secret is 32 random bytes)
// Stored form:   only sha256(whole token) in the tokens file, never the token.
// A future mTLS mode can replace the credential without changing what the rest
// of the router sees: an `identity` object { tenantId, deploymentId, ... }.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const TOKEN_HEADER = "x-prefixrouter-token";
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;

export function tokensPath(config = {}) {
  return process.env.PREFIXROUTER_TOKENS_FILE || config.auth?.tokensFile || path.join(ROOT, "tokens.json");
}

export function authMode(config = {}) {
  const mode = config.auth?.mode ?? "off";
  if (mode !== "off" && mode !== "token") throw new Error(`config auth.mode must be "off" or "token" (got ${JSON.stringify(mode)})`);
  return mode;
}

export function hashToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function emptyStore() {
  return { tokens: [] };
}

// Cached by mtime so revocations take effect without a restart, and a busy
// router does not re-read the file per request.
let cache = { file: null, mtimeMs: -1, store: emptyStore() };
export function loadTokens(file) {
  let st;
  try {
    st = fs.statSync(file);
  } catch (e) {
    if (e.code === "ENOENT") return emptyStore();
    throw e;
  }
  if (st.mode & 0o002) throw new Error(`${file} is world-writable; refusing to trust it`);
  if (cache.file === file && cache.mtimeMs === st.mtimeMs) return cache.store;
  const store = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!store || !Array.isArray(store.tokens)) throw new Error(`${file} must contain {"tokens": [...]}`);
  cache = { file, mtimeMs: st.mtimeMs, store };
  return store;
}

function saveTokens(file, store) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
  cache = { file: null, mtimeMs: -1, store: emptyStore() };
}

// Returns { ok: true, identity } or { ok: false, reason }. The reason is for the
// operator's log; the caller only ever sees a generic message.
export function authenticate(req, config) {
  if (authMode(config) === "off") return { ok: true, identity: null };
  const presented = req.headers[TOKEN_HEADER];
  if (typeof presented !== "string" || presented === "") return { ok: false, reason: "missing_token" };
  const parts = presented.split(".");
  if (parts.length !== 3 || parts[0] !== "prt1" || !ID_RE.test(parts[1]) || parts[2] === "") {
    return { ok: false, reason: "malformed_token" };
  }
  let store;
  try {
    store = loadTokens(tokensPath(config));
  } catch (e) {
    return { ok: false, reason: `tokens_unavailable: ${e.message}` };
  }
  const entry = store.tokens.find((t) => t.id === parts[1]);
  // Hash even when the id is unknown, so timing does not reveal which ids exist.
  const given = Buffer.from(hashToken(presented), "hex");
  const stored = Buffer.from(entry?.sha256 ?? "0".repeat(64), "hex");
  const same = stored.length === given.length && crypto.timingSafeEqual(stored, given);
  if (!entry || !same) return { ok: false, reason: "unknown_or_wrong_token" };
  if (entry.disabled) return { ok: false, reason: "token_revoked", tokenId: entry.id };
  return {
    ok: true,
    identity: { tokenId: entry.id, tenantId: entry.tenantId, deploymentId: entry.deploymentId, hostId: entry.hostId ?? null },
  };
}

// Fields to merge into every log line for an authenticated request.
export function identityLog(req) {
  const i = req.identity;
  return i ? { tenantId: i.tenantId, deploymentId: i.deploymentId, authTokenId: i.tokenId } : {};
}

// --- token management (used by `prefixrouter token ...`) ---------------------

// Creates a token, stores only its hash, and writes the plaintext token to
// `outFile` (mode 0600, must not already exist). The token is never returned
// to the caller or printed, so it cannot land in a terminal or a log.
export function addToken({ file, id, tenantId, deploymentId, hostId, note, outFile }) {
  if (!ID_RE.test(id || "")) throw new Error("--id must be lowercase letters, digits, '-' or '_' (max 63)");
  if (!tenantId || !deploymentId) throw new Error("--tenant and --deployment are required");
  if (!outFile) throw new Error("--out <file> is required (the token is written there, mode 0600, never printed)");
  const store = loadTokens(file);
  if (store.tokens.some((t) => t.id === id)) throw new Error(`token id "${id}" already exists`);
  const token = `prt1.${id}.${crypto.randomBytes(32).toString("base64url")}`;
  fs.writeFileSync(outFile, token + "\n", { mode: 0o600, flag: "wx" });
  store.tokens.push({ id, sha256: hashToken(token), tenantId, deploymentId, ...(hostId ? { hostId } : {}), ...(note ? { note } : {}), createdAt: new Date().toISOString() });
  saveTokens(file, store);
}

export function revokeToken({ file, id }) {
  const store = loadTokens(file);
  const entry = store.tokens.find((t) => t.id === id);
  if (!entry) throw new Error(`no token with id "${id}"`);
  entry.disabled = true;
  entry.revokedAt = new Date().toISOString();
  saveTokens(file, store);
}

export function listTokens(file) {
  return loadTokens(file).tokens.map(({ id, tenantId, deploymentId, hostId, note, disabled, createdAt }) =>
    ({ id, tenantId, deploymentId, hostId, note, disabled: !!disabled, createdAt }));
}
