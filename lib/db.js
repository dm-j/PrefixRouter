// SQLite store for request-stats / retry_failure events (logs/usage.db), so usage
// history outlives the day-rotated JSONL and can be queried. JSONL stays the debug
// trail; this is the analytics copy. Each row is stamped with the prices (USD per million
// tokens, from prices.json) in force when it was recorded, so history can be re-costed later.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const LOG_DIR = process.env.PREFIXROUTER_LOG_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "logs");
let db;

function open() {
  if (db) return db;
  fs.mkdirSync(LOG_DIR, { recursive: true });
  db = new DatabaseSync(path.join(LOG_DIR, "usage.db"));
  db.exec(`CREATE TABLE IF NOT EXISTS events (
    ts TEXT NOT NULL, day TEXT NOT NULL, logtype TEXT NOT NULL, correlationId TEXT,
    endpoint TEXT, model TEXT, status INTEGER, ttftMs INTEGER, ttcMs INTEGER,
    inputTokens INTEGER, cacheReadInputTokens INTEGER, cacheCreationInputTokens INTEGER,
    outputTokens INTEGER, costUsd REAL, hasUsage INTEGER,
    UNIQUE (ts, correlationId, logtype));
    CREATE INDEX IF NOT EXISTS events_day ON events (day)`);
  // ponytail: append-only column migration for dbs created before these columns existed
  for (const col of ["simple TEXT", "priceIn REAL", "priceCacheRead REAL", "priceCacheWrite REAL", "priceOut REAL"]) {
    try { db.exec(`ALTER TABLE events ADD COLUMN ${col}`); } catch { /* already there */ }
  }
  return db;
}

// Rates for a model from prices.json, or null if unpriced. Read per call: tiny file, ~10 inserts/min.
// cacheRead/cacheWrite default to the input rate when the file omits them.
export function rates(model) {
  let p;
  try {
    p = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "prices.json"), "utf8"))[model];
  } catch { /* no/invalid prices.json = nothing priced */ }
  return p ? { in: p.input || 0, cr: p.cacheRead ?? p.input ?? 0, cw: p.cacheWrite ?? p.input ?? 0, out: p.output || 0 } : null;
}

// Stamp rows recorded before their model had a price (or before stamping existed) with the
// current rates. Only fills NULLs, never overwrites an existing stamp.
export function stampMissing() {
  const d = open();
  for (const { model } of d.prepare(`SELECT DISTINCT model FROM events WHERE priceIn IS NULL AND logtype = 'request-stats'`).all()) {
    const r = rates(model);
    if (r) d.prepare(`UPDATE events SET priceIn=?, priceCacheRead=?, priceCacheWrite=?, priceOut=? WHERE model=? AND priceIn IS NULL AND logtype='request-stats'`).run(r.in, r.cr, r.cw, r.out, model);
  }
}

// Idempotent (INSERT OR IGNORE on ts+correlationId+logtype), so JSONL import can be re-run.
export function recordEvent(e) {
  if (e.logtype !== "request-stats" && e.logtype !== "retry_failure") return;
  const t = e.tokens;
  const model = e.upstreamModel ?? e.model ?? null;
  const r = e.logtype === "request-stats" ? rates(model) : null;
  open().prepare(`INSERT OR IGNORE INTO events VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    e["timestamp-utc"], e["timestamp-utc"].slice(0, 10), e.logtype, e.correlationId ?? null,
    e.endpoint ?? null, model, e.status ?? null, e.ttftMs ?? null, e.ttcMs ?? null,
    t?.inputTokens ?? 0, t?.cacheReadInputTokens ?? 0, t?.cacheCreationInputTokens ?? 0, t?.outputTokens ?? 0,
    e.costUsd ?? 0, t ? 1 : 0, e.simpleName ?? null, r?.in ?? null, r?.cr ?? null, r?.cw ?? null, r?.out ?? null,
  );
}

export function importJsonl() {
  for (const f of fs.readdirSync(LOG_DIR).filter((f) => /^\d{4}-\d\d-\d\d\.jsonl$/.test(f))) {
    for (const line of fs.readFileSync(path.join(LOG_DIR, f), "utf8").split("\n")) {
      try { recordEvent(JSON.parse(line)); } catch { /* skip bad line */ }
    }
  }
}

export function eventsSince(day) {
  return open().prepare(`SELECT * FROM events WHERE day >= ? ORDER BY ts`).all(day);
}
