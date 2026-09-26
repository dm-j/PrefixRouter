// SQLite store for request-stats / retry_failure events (logs/usage.db), so usage
// history outlives the day-rotated JSONL and can be queried. JSONL stays the debug
// trail; this is the analytics copy. Prices are NOT stored -- applied at query time.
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
  // ponytail: one-line migration for dbs created before simpleName existed
  try { db.exec(`ALTER TABLE events ADD COLUMN simple TEXT`); } catch { /* already there */ }
  return db;
}

// Idempotent (INSERT OR IGNORE on ts+correlationId+logtype), so JSONL import can be re-run.
export function recordEvent(e) {
  if (e.logtype !== "request-stats" && e.logtype !== "retry_failure") return;
  const t = e.tokens;
  open().prepare(`INSERT OR IGNORE INTO events VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    e["timestamp-utc"], e["timestamp-utc"].slice(0, 10), e.logtype, e.correlationId ?? null,
    e.endpoint ?? null, e.upstreamModel ?? e.model ?? null, e.status ?? null, e.ttftMs ?? null, e.ttcMs ?? null,
    t?.inputTokens ?? 0, t?.cacheReadInputTokens ?? 0, t?.cacheCreationInputTokens ?? 0, t?.outputTokens ?? 0,
    e.costUsd ?? 0, t ? 1 : 0, e.simpleName ?? null,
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
