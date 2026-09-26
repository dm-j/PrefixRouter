// Global (process-wide) health/circuit-breaker state for models used in
// fallback chains. Deliberately a module-level Map, not per-request state --
// once a model is discovered down, every subsequent request (any caller)
// skips straight past it instead of re-discovering the outage itself.
//
// State machine per model: closed -> (enough failures) -> open
// -> (backoff elapses) -> half-open -> (probe result) -> closed | open (longer backoff)
//
// ponytail: in-memory only, resets on process restart -- no requirement
// forces surviving a restart, and a fresh process re-probing everything
// once is the correct/safe behavior anyway.

function envInt(name, fallback) {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

// Gentle retry: a couple of quick, fixed-delay attempts on the same model
// before giving up on it for this request.
export const RETRY_ATTEMPTS = envInt("PREFIXROUTER_RETRY_ATTEMPTS", 2);
export const RETRY_DELAY_MS = envInt("PREFIXROUTER_RETRY_DELAY_MS", 200);

// Circuit breaker: how many exhausted requests before a model is skipped
// outright (rather than retried) by later requests.
const BREAKER_THRESHOLD = envInt("PREFIXROUTER_BREAKER_THRESHOLD", 3);

// Bounded exponential backoff (with jitter) for how long a model stays
// skipped before a single probe request is allowed through again.
const BACKOFF_BASE_MS = envInt("PREFIXROUTER_BACKOFF_BASE_MS", 1000);
const BACKOFF_MAX_MS = envInt("PREFIXROUTER_BACKOFF_MAX_MS", 60_000);
const BACKOFF_JITTER_MS = envInt("PREFIXROUTER_BACKOFF_JITTER_MS", 500);

const state = new Map(); // model string -> { failures, breaker, openedAt, backoffMs }

function entry(model) {
  let e = state.get(model);
  if (!e) {
    e = { failures: 0, breaker: "closed", openedAt: 0, backoffMs: BACKOFF_BASE_MS };
    state.set(model, e);
  }
  return e;
}

function jitter() {
  return Math.floor(Math.random() * BACKOFF_JITTER_MS);
}

// May this model be attempted right now? Closed/half-open: yes. Open: only
// once its backoff window has elapsed, at which point it becomes half-open
// (a single probe is allowed through; the caller must report the result via
// recordSuccess/recordFailure).
export function isAvailable(model) {
  const e = entry(model);
  if (e.breaker !== "open") return true;
  if (Date.now() >= e.openedAt + e.backoffMs) {
    e.breaker = "half-open";
    return true;
  }
  return false;
}

// Returns { probeSucceeded } -- true when this success was the half-open
// probe that closes the breaker back up, so the caller can log it as a
// distinct "breaker retry-attempt succeeded" event rather than a plain
// success.
export function recordSuccess(model) {
  const e = entry(model);
  const probeSucceeded = e.breaker === "half-open";
  e.failures = 0;
  e.breaker = "closed";
  e.backoffMs = BACKOFF_BASE_MS;
  return { probeSucceeded };
}

// Call once gentle retries are exhausted for this model on this request.
// Returns { breakerOpened, probeFailed } so the caller can log the right
// event: a probe failure (still-open half-open retry) is distinct from the
// breaker opening for the first time.
export function recordFailure(model) {
  const e = entry(model);
  e.failures += 1;
  if (e.breaker === "half-open") {
    // The probe failed -- still down, back off further before trying again.
    e.backoffMs = Math.min(e.backoffMs * 2, BACKOFF_MAX_MS) + jitter();
    e.breaker = "open";
    e.openedAt = Date.now();
    return { breakerOpened: false, probeFailed: true };
  }
  if (e.failures >= BREAKER_THRESHOLD) {
    const justOpened = e.breaker !== "open";
    e.breaker = "open";
    e.openedAt = Date.now();
    e.backoffMs = BACKOFF_BASE_MS + jitter();
    return { breakerOpened: justOpened, probeFailed: false };
  }
  return { breakerOpened: false, probeFailed: false };
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Test/ops escape hatch.
export function resetHealth() {
  state.clear();
}

// Snapshot of every model's breaker state seen since process start, for the
// /status endpoint. Not live availability -- isAvailable() can flip
// open -> half-open on the next call for an entry that's still shown "open"
// here if its backoff has since elapsed.
export function listState() {
  const now = Date.now();
  return Object.fromEntries(
    [...state.entries()].map(([model, e]) => [
      model,
      {
        breaker: e.breaker,
        failures: e.failures,
        backoffMs: e.backoffMs,
        ...(e.breaker === "open" ? { retryInMs: Math.max(0, e.openedAt + e.backoffMs - now) } : {}),
      },
    ])
  );
}
