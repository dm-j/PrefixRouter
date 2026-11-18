// SQLite store for request-stats / retry_failure events (logs/usage.db), so usage
// history outlives the day-rotated JSONL and can be queried. JSONL stays the debug
// trail; this is the analytics copy.
//
// Pricing is normalized: providers (an endpoint name) and models (a friendly name) are joined
// by provider_models, which carry the provider's own model string; prices hang off a
// provider_model with a start_date and an optional end_date (NULL = until further notice).
// Cost is looked up by event day at query time, so prices can be added, fixed or scheduled
// for the future without touching event rows. Both dates are inclusive UTC days.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const LOG_DIR = process.env.PREFIXROUTER_LOG_DIR || path.join(ROOT, "logs");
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
    CREATE INDEX IF NOT EXISTS events_day ON events (day);
    CREATE TABLE IF NOT EXISTS providers (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
    CREATE TABLE IF NOT EXISTS models (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
    CREATE TABLE IF NOT EXISTS provider_models (
      id INTEGER PRIMARY KEY,
      provider_id INTEGER NOT NULL REFERENCES providers(id),
      model_id INTEGER NOT NULL REFERENCES models(id),
      provider_model_name TEXT NOT NULL,
      UNIQUE (provider_id, provider_model_name));
    CREATE TABLE IF NOT EXISTS prices (
      id INTEGER PRIMARY KEY,
      provider_model_id INTEGER NOT NULL REFERENCES provider_models(id),
      start_date TEXT NOT NULL, end_date TEXT,
      input REAL, cache_read REAL, cache_write REAL, output REAL);
    CREATE INDEX IF NOT EXISTS prices_pm ON prices (provider_model_id, start_date);
    CREATE TABLE IF NOT EXISTS request_context (
      ts TEXT NOT NULL, day TEXT NOT NULL, correlationId TEXT NOT NULL, sessionId TEXT,
      endpoint TEXT, model TEXT, requestedModel TEXT, messageCount INTEGER,
      totalBytes INTEGER, totalUnits INTEGER, segments TEXT NOT NULL,
      UNIQUE (correlationId, endpoint, model));
    CREATE INDEX IF NOT EXISTS request_context_day ON request_context (day);
    CREATE INDEX IF NOT EXISTS request_context_session ON request_context (sessionId);
    CREATE TABLE IF NOT EXISTS subscriptions (
      id INTEGER PRIMARY KEY,
      provider_id INTEGER NOT NULL REFERENCES providers(id),
      start_date TEXT NOT NULL, end_date TEXT,
      monthly_fee REAL, monthly_credit REAL)`);
  // ponytail: append-only column migration for dbs created before these columns existed.
  // priceIn..priceOut are the retired per-row price stamps: no longer read or written, kept as history.
  for (const col of ["simple TEXT", "priceIn REAL", "priceCacheRead REAL", "priceCacheWrite REAL", "priceOut REAL", "provider_model_id INTEGER"]) {
    try { db.exec(`ALTER TABLE events ADD COLUMN ${col}`); } catch { /* already there */ }
  }
  try { db.exec("ALTER TABLE request_context ADD COLUMN simple TEXT"); } catch { /* already there */ }
  for (const t of ["events", "request_context"]) {
    try { db.exec(`ALTER TABLE ${t} ADD COLUMN agentGroup TEXT`); } catch { /* already there */ }
  }
  // optional peak window on a price: peak_days "1-5" (ISO weekdays, Mon=1) and peak_hours "12-18"
  // (UTC, start inclusive, end exclusive) switch an event to the peak_* rates
  for (const col of ["peak_input REAL", "peak_cache_read REAL", "peak_cache_write REAL", "peak_output REAL", "peak_days TEXT", "peak_hours TEXT"]) {
    try { db.exec(`ALTER TABLE prices ADD COLUMN ${col}`); } catch { /* already there */ }
  }
  return db;
}

// Id of the provider_model for (endpoint, upstream model string), creating provider / model /
// join rows as needed so an unseen model never breaks recording. `modelName` (the friendly
// name) is only used when the join row doesn't exist yet.
const pmIds = new Map();
function providerModel(endpoint, upstream, modelName) {
  const key = `${endpoint}\t${upstream}`;
  if (pmIds.has(key)) return pmIds.get(key);
  const d = open();
  const find = () => d.prepare(`SELECT pm.id FROM provider_models pm JOIN providers p ON p.id = pm.provider_id
    WHERE p.name = ? AND pm.provider_model_name = ?`).get(endpoint, upstream)?.id;
  let id = find();
  if (!id) {
    d.prepare("INSERT OR IGNORE INTO providers (name) VALUES (?)").run(endpoint);
    d.prepare("INSERT OR IGNORE INTO models (name) VALUES (?)").run(modelName);
    d.prepare(`INSERT INTO provider_models (provider_id, model_id, provider_model_name)
      SELECT p.id, m.id, ? FROM providers p, models m WHERE p.name = ? AND m.name = ?`).run(upstream, endpoint, modelName);
    id = find();
  }
  pmIds.set(key, id);
  return id;
}

const inRange = (spec, n, endExclusive) => {
  const [lo, hi] = spec.split("-").map(Number);
  return n >= lo && (endExclusive ? n < hi : n <= hi);
};

// Returns a (provider_model_id, timestamp) -> {in, cr, cw, out} function (USD per million tokens),
// or null when that provider_model has no price record covering the timestamp's UTC day (caller
// falls back to the logged cost). A date-only string works too (never peak). NULL price columns
// count as 0. If the record has a peak window and the timestamp falls in it (weekday in
// peak_days, hour in peak_hours; either may be unset = any), the peak_* rates apply. If several
// records cover the day, log an error naming them and use the one with the latest start_date
// (highest id on a tie); nothing is modified or deleted, so the overlap can be repaired later.
// The record per (provider_model, day) is memoized per returned function.
export function priceLookup() {
  const memo = new Map();
  const q = open().prepare(`SELECT * FROM prices WHERE provider_model_id = ? AND start_date <= ?
    AND (end_date IS NULL OR end_date >= ?) ORDER BY start_date DESC, id DESC`);
  return (pmId, ts) => {
    const day = ts.slice(0, 10);
    const key = `${pmId}\t${day}`;
    if (!memo.has(key)) {
      const rows = q.all(pmId, day, day);
      if (rows.length > 1) console.error(`price overlap: provider_model ${pmId} on ${day} matches price ids ${rows.map((r) => r.id).join(", ")}; using ${rows[0].id}`);
      memo.set(key, rows[0] ?? null);
    }
    const r = memo.get(key);
    if (!r) return null;
    const t = new Date(ts);
    const peak = (r.peak_days || r.peak_hours) && (!r.peak_days || inRange(r.peak_days, t.getUTCDay() || 7)) && (!r.peak_hours || inRange(r.peak_hours, t.getUTCHours(), true));
    return peak
      ? { in: r.peak_input ?? 0, cr: r.peak_cache_read ?? 0, cw: r.peak_cache_write ?? 0, out: r.peak_output ?? 0 }
      : { in: r.input ?? 0, cr: r.cache_read ?? 0, cw: r.cache_write ?? 0, out: r.output ?? 0 };
  };
}

// Returns a (provider name, day) -> {fee, credit} function (USD per month) for flat-fee plans, or
// null when the provider has no plan covering the day. Same rules as priceLookup: NULL = 0,
// overlaps are logged and the latest start wins, nothing is modified.
export function subscriptionLookup() {
  const memo = new Map();
  const q = open().prepare(`SELECT s.* FROM subscriptions s JOIN providers p ON p.id = s.provider_id
    WHERE p.name = ? AND s.start_date <= ? AND (s.end_date IS NULL OR s.end_date >= ?) ORDER BY s.start_date DESC, s.id DESC`);
  return (provider, day) => {
    const key = `${provider}\t${day}`;
    if (memo.has(key)) return memo.get(key);
    const rows = q.all(provider, day, day);
    if (rows.length > 1) console.error(`subscription overlap: provider ${provider} on ${day} matches subscription ids ${rows.map((r) => r.id).join(", ")}; using ${rows[0].id}`);
    const r = rows[0];
    const s = r ? { fee: r.monthly_fee ?? 0, credit: r.monthly_credit ?? 0 } : null;
    memo.set(key, s);
    return s;
  };
}

// Like addPrice: an earlier open-ended plan for the provider is ended the day before `from`.
export function addSubscription({ provider, from, to = null, fee, credit }) {
  const date = /^\d{4}-\d\d-\d\d$/;
  if (!provider || !date.test(from) || (to && !date.test(to))) throw new Error("need provider, from=YYYY-MM-DD (to optional)");
  const d = open();
  d.prepare("INSERT OR IGNORE INTO providers (name) VALUES (?)").run(provider);
  const pid = d.prepare("SELECT id FROM providers WHERE name = ?").get(provider).id;
  const closed = d.prepare("UPDATE subscriptions SET end_date = ? WHERE provider_id = ? AND end_date IS NULL AND start_date < ?").run(dayBefore(from), pid, from).changes;
  d.prepare("INSERT INTO subscriptions (provider_id, start_date, end_date, monthly_fee, monthly_credit) VALUES (?,?,?,?,?)")
    .run(pid, from, to, fee ?? null, credit ?? null);
  return { closedOpenEnded: closed };
}

export function listSubscriptions() {
  return open().prepare(`SELECT s.id, p.name AS provider, s.start_date AS start, s.end_date AS end, s.monthly_fee AS fee, s.monthly_credit AS credit
    FROM subscriptions s JOIN providers p ON p.id = s.provider_id ORDER BY p.name, s.start_date, s.id`).all();
}

const dayBefore = (d) => new Date(Date.parse(d) - 864e5).toISOString().slice(0, 10);

// Add a price for a provider's model (created if new) effective from `from` (YYYY-MM-DD) to `to`
// (default: until further notice). An open-ended record that started earlier is ended the day
// before, so a price change is one call; any other overlap is left for priceLookup to report.
// `peak` (optional) = { input, cacheRead, cacheWrite, output, days: "1-5", hours: "12-18" }: rates
// that apply instead during that UTC weekday/hour window (days = ISO weekdays Mon=1..Sun=7, a
// range; hours = start inclusive, end exclusive). Outside the window the main rates apply.
export function addPrice({ provider, name, model, from, to = null, input, cacheRead, cacheWrite, output, peak = {} }) {
  const date = /^\d{4}-\d\d-\d\d$/;
  if (!provider || !name || !date.test(from) || (to && !date.test(to))) throw new Error("need provider, name, from=YYYY-MM-DD (to optional)");
  if ((peak.days && !/^[1-7]-[1-7]$/.test(peak.days)) || (peak.hours && !/^\d{1,2}-\d{1,2}$/.test(peak.hours))) throw new Error("peak days is like 1-5 (ISO weekdays), peak hours like 12-18 (UTC)");
  const d = open();
  const pm = providerModel(provider, name, model || name);
  const closed = d.prepare("UPDATE prices SET end_date = ? WHERE provider_model_id = ? AND end_date IS NULL AND start_date < ?").run(dayBefore(from), pm, from).changes;
  d.prepare(`INSERT INTO prices (provider_model_id, start_date, end_date, input, cache_read, cache_write, output,
      peak_input, peak_cache_read, peak_cache_write, peak_output, peak_days, peak_hours) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(pm, from, to, input ?? null, cacheRead ?? null, cacheWrite ?? null, output ?? null,
      peak.input ?? null, peak.cacheRead ?? null, peak.cacheWrite ?? null, peak.output ?? null, peak.days ?? null, peak.hours ?? null);
  return { providerModelId: pm, closedOpenEnded: closed };
}

export function listPrices() {
  return open().prepare(`SELECT pr.id, p.name AS provider, pm.provider_model_name AS providerModel, m.name AS model,
      pr.start_date AS start, pr.end_date AS end, pr.input, pr.cache_read AS cacheRead, pr.cache_write AS cacheWrite, pr.output,
      pr.peak_input AS peakInput, pr.peak_cache_read AS peakCacheRead, pr.peak_cache_write AS peakCacheWrite, pr.peak_output AS peakOutput,
      pr.peak_days AS peakDays, pr.peak_hours AS peakHours
    FROM prices pr JOIN provider_models pm ON pm.id = pr.provider_model_id
    JOIN providers p ON p.id = pm.provider_id JOIN models m ON m.id = pm.model_id
    ORDER BY p.name, pm.provider_model_name, pr.start_date, pr.id`).all();
}

// One-time upgrade for dbs recorded before provider_models existed: link old events to a
// provider_model (friendly name = recorded simple name, else `simpleOf[model]`, else the model
// string). Run before importJsonl so recorded names beat the first (possibly nameless) log line.
export function linkLegacyEvents(simpleOf = {}) {
  const d = open();
  const legacy = d.prepare(`SELECT endpoint, model, MAX(simple) AS simple FROM events
    WHERE provider_model_id IS NULL AND endpoint IS NOT NULL AND model IS NOT NULL GROUP BY endpoint, model`).all();
  for (const { endpoint, model, simple } of legacy) {
    const id = providerModel(endpoint, model, simple || simpleOf[model] || model);
    d.prepare("UPDATE events SET provider_model_id = ? WHERE provider_model_id IS NULL AND endpoint = ? AND model = ?").run(id, endpoint, model);
  }
}

// If there are no prices yet, seed them from the legacy prices.json as open-ended records from
// 1970-01-01 (that file's rates were constant per model).
// ponytail: drop this (and the file) once every install has migrated.
export function seedPrices() {
  const d = open();
  if (d.prepare("SELECT 1 FROM prices LIMIT 1").get()) return;
  let seed = {};
  try { seed = JSON.parse(fs.readFileSync(path.join(ROOT, "prices.json"), "utf8")); } catch { /* no legacy file */ }
  for (const [upstream, p] of Object.entries(seed)) {
    for (const { id } of d.prepare("SELECT id FROM provider_models WHERE provider_model_name = ?").all(upstream)) {
      d.prepare("INSERT INTO prices (provider_model_id, start_date, input, cache_read, cache_write, output) VALUES (?, '1970-01-01', ?,?,?,?)")
        .run(id, p.input ?? null, p.cacheRead ?? null, p.cacheWrite ?? null, p.output ?? null);
    }
  }
}

// Idempotent (INSERT OR IGNORE on ts+correlationId+logtype), so JSONL import can be re-run.
// `simpleOf` (upstream model -> friendly name) only matters when the event has no simpleName
// and its provider_model doesn't exist yet.
export function recordEvent(e, simpleOf = {}) {
  if (e.logtype !== "request-stats" && e.logtype !== "retry_failure") return;
  const t = e.tokens;
  const model = e.upstreamModel ?? e.model ?? null;
  const pm = e.endpoint && model ? providerModel(e.endpoint, model, e.simpleName || simpleOf[model] || model) : null;
  open().prepare(`INSERT OR IGNORE INTO events (ts, day, logtype, correlationId, endpoint, model, status, ttftMs, ttcMs,
      inputTokens, cacheReadInputTokens, cacheCreationInputTokens, outputTokens, costUsd, hasUsage, simple, provider_model_id, agentGroup)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    e["timestamp-utc"], e["timestamp-utc"].slice(0, 10), e.logtype, e.correlationId ?? null,
    e.endpoint ?? null, model, e.status ?? null, e.ttftMs ?? null, e.ttcMs ?? null,
    t?.inputTokens ?? 0, t?.cacheReadInputTokens ?? 0, t?.cacheCreationInputTokens ?? 0, t?.outputTokens ?? 0,
    e.costUsd ?? 0, t ? 1 : 0, e.simpleName ?? null, pm, e.agentGroup ?? null,
  );
}

// One row per delivery attempt (a fallback chain can try several models under one correlationId).
// Response token counts live in `events` under the same correlationId -- join, don't copy.
export function recordContext(c) {
  open().prepare(`INSERT OR IGNORE INTO request_context (ts, day, correlationId, sessionId, endpoint, model, requestedModel, simple,
      messageCount, totalBytes, totalUnits, segments, agentGroup) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    c.ts, c.ts.slice(0, 10), c.correlationId, c.sessionId ?? null, c.endpoint ?? null, c.model ?? null, c.requestedModel ?? null,
    c.simple ?? null, c.messageCount, c.totalBytes, c.totalUnits, JSON.stringify(c.segments), c.agentGroup ?? null,
  );
}

export function contextRows(since, { session, model } = {}) {
  return open().prepare(`SELECT c.*, e.inputTokens, e.cacheReadInputTokens, e.cacheCreationInputTokens, e.outputTokens, e.hasUsage
    FROM request_context c
    LEFT JOIN events e ON e.correlationId = c.correlationId AND e.logtype = 'request-stats' AND e.endpoint IS c.endpoint AND e.model IS c.model
    WHERE c.day >= ? AND (? IS NULL OR c.sessionId = ?) AND (? IS NULL OR c.model = ? OR c.requestedModel = ? OR c.simple = ? OR c.endpoint = ?)
    ORDER BY c.ts`).all(since, session ?? null, session ?? null, model ?? null, model ?? null, model ?? null, model ?? null, model ?? null);
}

// How many real prompt tokens one router size unit is worth for this (provider, upstream model), measured from recent
// requests whose responses reported usage. { ratio, samples }; ratio is null with no samples.
export function tokensPerUnit(endpoint, model, { days = 7, limit = 200 } = {}) {
  const since = new Date(Date.now() - (days - 1) * 864e5).toISOString().slice(0, 10);
  const r = open().prepare(`SELECT COUNT(*) AS samples, SUM(u) AS units, SUM(tok) AS tokens FROM (
      SELECT c.totalUnits AS u, e.inputTokens + e.cacheReadInputTokens + e.cacheCreationInputTokens AS tok
      FROM request_context c
      JOIN events e ON e.correlationId = c.correlationId AND e.logtype = 'request-stats' AND e.endpoint IS c.endpoint AND e.model IS c.model
      WHERE c.day >= ? AND c.endpoint IS ? AND c.model IS ? AND e.hasUsage = 1 AND c.totalUnits > 0
      ORDER BY c.ts DESC LIMIT ?)`).get(since, endpoint ?? null, model ?? null, limit);
  return { samples: r.samples, ratio: r.samples && r.units ? r.tokens / r.units : null };
}

export function importJsonl(simpleOf = {}) {
  for (const f of fs.readdirSync(LOG_DIR).filter((f) => /^\d{4}-\d\d-\d\d\.jsonl$/.test(f))) {
    for (const line of fs.readFileSync(path.join(LOG_DIR, f), "utf8").split("\n")) {
      try { recordEvent(JSON.parse(line), simpleOf); } catch { /* skip bad line */ }
    }
  }
}

export function eventsSince(day) {
  return open().prepare(`SELECT e.*, m.name AS modelName FROM events e
    LEFT JOIN provider_models pm ON pm.id = e.provider_model_id LEFT JOIN models m ON m.id = pm.model_id
    WHERE e.day >= ? ORDER BY e.ts`).all(day);
}
