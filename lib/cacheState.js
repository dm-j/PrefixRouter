// Tracks the last time each (sessionId, model) pair successfully sent
// inference, so callers can ask whether a provider's prompt cache is still
// expected to be live. Per-model, not per-provider -- switching models on
// the same provider is a cache miss even though the provider is unchanged.
//
// ponytail: in-memory only, resets on process restart -- same reasoning as
// lib/health.js. A fresh process has no cache history for anyone anyway, so
// "everything reports expired" is the correct answer, not a bug to work around.

export const DEFAULT_TTL_MS = 5 * 60 * 1000;

const state = new Map(); // sessionId -> Map<model, lastSentMs>

export function recordSend(sessionId, model) {
  let models = state.get(sessionId);
  if (!models) {
    models = new Map();
    state.set(sessionId, models);
  }
  models.set(model, Date.now());
}

// No record (never sent, or sent under a different model) reads the same as
// expired -- the caller gets no benefit from telling those apart.
export function status(sessionId, model, ttlMs) {
  const lastSent = state.get(sessionId)?.get(model);
  if (lastSent === undefined) return "expired";
  return Date.now() - lastSent <= ttlMs ? "live" : "expired";
}

// Test/ops escape hatch.
export function resetCacheState() {
  state.clear();
}
