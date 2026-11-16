// Structured request logging -- JSONL, one file per calendar day, 5 days
// retained. Never logs message content, only routing metadata: enough to
// spot a troublesome upstream (ollama hanging/timing out, a provider erroring)
// without keeping any conversation text on disk.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { recordEvent } from "./db.js";
import { recordLedger } from "./ledger.js";
import { loadConfig } from "./config.js";

export const LOG_DIR = process.env.PREFIXROUTER_LOG_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "logs");
const RETAIN_DAYS = 5;

// Numeric so callers/readers can filter with `level >= N` instead of matching
// strings. Higher = more severe.
export const LEVEL = { TRACE: 0, DEBUG: 1, INFO: 2, WARN: 3, ERROR: 4, FATAL: 5 };

// Maps an HTTP status (number) or one of our own sentinel strings ("error",
// "routing_error") to a LEVEL. A misconfigured rule is a warning (fix your
// config); a fetch/timeout failure or a 5xx from upstream is an error; 4xx is
// a warning (the request itself was rejected, router is working fine).
export function levelFor(status) {
  if (status === "error") return LEVEL.ERROR;
  if (status === "routing_error") return LEVEL.WARN;
  if (typeof status === "number") {
    if (status >= 500) return LEVEL.ERROR;
    if (status >= 400) return LEVEL.WARN;
    return LEVEL.INFO;
  }
  return LEVEL.INFO;
}

function todayStr() {
  return new Date().toISOString().slice(0, 10); // YYYY-MM-DD
}

function logPath() {
  return path.join(LOG_DIR, `${todayStr()}.jsonl`);
}

// Pruning is O(files in dir), cheap, but no need to run it on every single
// request -- once a minute is plenty for a "delete yesterday-before-last" job.
let lastPrune = 0;
function pruneOldLogs() {
  const now = Date.now();
  if (now - lastPrune < 60_000) return;
  lastPrune = now;
  let files;
  try {
    files = fs.readdirSync(LOG_DIR);
  } catch {
    return; // doesn't exist yet -- logRequest's mkdirSync handles creation
  }
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - (RETAIN_DAYS - 1));
  const cutoffStr = cutoff.toISOString().slice(0, 10);
  for (const f of files) {
    if (f.endsWith(".jsonl") && f.slice(0, 10) < cutoffStr) {
      fs.unlinkSync(path.join(LOG_DIR, f));
    }
  }
}

// One line per request, written once the outcome (or timeout/error) is known.
// `target` should already be host-only (see hostOnly() below) -- never pass a
// full URL that could carry a path/query with anything sensitive in it.
//
// `logtype` defaults to "request" but callers can pass another value (e.g.
// "startup", "config-reload") so a reader can dump every kind of event into
// the same file and still `jq 'select(.logtype=="request")'` to isolate one,
// or leave it unfiltered for cross-type analysis. `level` defaults to a
// severity derived from `status` (see levelFor) but can be overridden.
// `timestamp-utc` is spelled out (not `ts`) so nobody has to guess or check
// the code to know the timezone -- it's always UTC, always this key.
export function logRequest(entry) {
  pruneOldLogs();
  fs.mkdirSync(LOG_DIR, { recursive: true });
  const line = {
    "timestamp-utc": new Date().toISOString(),
    logtype: "request",
    level: levelFor(entry.status),
    ...entry,
  };
  fs.appendFileSync(logPath(), JSON.stringify(line) + "\n");
  recordLedger(line, loadConfig()); // no-op unless a ledger is configured; never throws
  try {
    recordEvent(line);
  } catch (err) {
    // analytics copy only -- never let it fail a request
    console.error(`usage.db write failed: ${err.message}`);
  }
}

// Reads today's log file and returns every line whose logtype is one of
// `logtypes` (default: the failure/retry/breaker event types) -- for the
// /status endpoint's "today's error log" section. Truncates to the most
// recent `limit` matches so a noisy day doesn't blow up the response.
export function readTodayEvents(logtypes = ["failure", "retry_failure", "breaker_open", "breaker_probe_success", "breaker_probe_failure"], limit = 500) {
  let raw;
  try {
    raw = fs.readFileSync(logPath(), "utf8");
  } catch {
    return [];
  }
  const types = new Set(logtypes);
  const events = [];
  for (const line of raw.split("\n")) {
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (types.has(entry.logtype)) events.push(entry);
  }
  return events.slice(-limit);
}

export function hostOnly(url) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}
