// Tracks the last time each (sessionId, endpoint + upstream model) pair successfully sent
// inference, so /cache-status can ask whether a provider's prompt cache is still expected to
// be live (see lib/cacheProbes.js for how "live" is decided). Keyed by where the request
// actually lands, not the client's model string, so aliases and direct model names that hit
// the same provider model share state. Switching models is a miss even on the same provider.
//
// ponytail: in-memory only, resets on process restart -- same reasoning as
// lib/health.js. A fresh process has no cache history for anyone anyway, so
// "everything reports expired" is the correct answer, not a bug to work around.

export const DEFAULT_TTL_MS = 5 * 60 * 1000;

const state = new Map(); // sessionId -> Map<cacheKey, lastSentMs>

export const cacheKey = (endpointName, upstreamModel) => `${endpointName}/${upstreamModel}`;

export function recordSend(sessionId, key) {
  let keys = state.get(sessionId);
  if (!keys) {
    keys = new Map();
    state.set(sessionId, keys);
  }
  keys.set(key, Date.now());
}

// ms timestamp of the last send, or undefined if never.
export function lastSent(sessionId, key) {
  return state.get(sessionId)?.get(key);
}

// Time-based answer. No record (never sent, or sent under a different key) reads the same as
// expired -- the caller gets no benefit from telling those apart.
export function status(sessionId, key, ttlMs) {
  const t = lastSent(sessionId, key);
  if (t === undefined) return "expired";
  return Date.now() - t <= ttlMs ? "live" : "expired";
}

// Test/ops escape hatch.
export function resetCacheState() {
  state.clear();
}
