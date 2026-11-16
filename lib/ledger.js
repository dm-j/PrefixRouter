// Host-scoped, append-only inference ledger (Hive; architecture v0.5 section 11.3).
// Off unless a ledger directory and a host id are configured, so `main`
// behaviour is unchanged.
//
//   <dir>/active/<YYYYMMDD>T<HHMM>Z.jsonl            being written; never replicated
//   <dir>/sealed/hosts/<hostId>/YYYY/MM/DD/HHMM.jsonl             immutable, complete
//   <dir>/sealed/hosts/<hostId>/YYYY/MM/DD/HHMM.manifest.json     hash + counts
//
// Only `sealed/` is meant to be replicated (e.g. a Syncthing folder). This host
// is the sole writer of its own namespace. A segment is sealed when its UTC
// period has ended: fsync, hash, manifest first, then the segment is renamed
// into place atomically, so a segment that is visible is complete. After a
// crash, a partial last line is dropped when the file is next sealed or
// reopened, and the dropped byte count is recorded in the manifest.
//
// One router per ledger directory. An event is a metadata record (identity,
// model, provider, status, latency, token counts, estimated cost): never
// message content. Retried attempts are separate events; consumers import by
// `eventId`, so re-reading a segment is harmless. Costs are estimates (the
// router's own price table), not invoices. Segment signatures (tamper
// evidence) are not implemented yet.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const LEDGER_LOGTYPES = new Set(["request-stats", "retry_failure", "upstream_error"]);
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
export const SCHEMA = 1;

export function ledgerSettings(config = {}, env = process.env) {
  const c = config.ledger || {};
  const dir = env.PREFIXROUTER_LEDGER_DIR || c.dir;
  if (!dir) return null;
  const hostId = env.PREFIXROUTER_HOST_ID || c.hostId;
  if (!ID_RE.test(hostId || "")) throw new Error("ledger needs a hostId (config ledger.hostId or PREFIXROUTER_HOST_ID): lowercase letters, digits, '-' or '_'");
  const segmentMinutes = Number(c.segmentMinutes ?? 60);
  if (!Number.isInteger(segmentMinutes) || segmentMinutes < 1 || 1440 % segmentMinutes !== 0) {
    throw new Error("ledger.segmentMinutes must be a whole number of minutes that divides a day (1, 5, 10, 15, 30, 60, 120, 1440 ...)");
  }
  // Optional fixed identity for a single-tenant instance (no token authentication):
  // { "tenantId": "...", "deploymentId": "..." }. A verified token identity wins.
  const identity = c.identity || {};
  for (const k of ["tenantId", "deploymentId"]) {
    if (identity[k] !== undefined && !ID_RE.test(String(identity[k]))) throw new Error(`ledger.identity.${k} must be lowercase letters, digits, '-' or '_'`);
  }
  return { dir: path.resolve(dir), hostId, segmentMinutes, identity };
}

const pad = (n, w = 2) => String(n).padStart(w, "0");

// Start of the UTC segment containing `date`.
export function segmentStart(date, segmentMinutes) {
  const d = new Date(date);
  const minuteOfDay = d.getUTCHours() * 60 + d.getUTCMinutes();
  const start = Math.floor(minuteOfDay / segmentMinutes) * segmentMinutes;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, start));
}

const activeName = (start) =>
  `${start.getUTCFullYear()}${pad(start.getUTCMonth() + 1)}${pad(start.getUTCDate())}T${pad(start.getUTCHours())}${pad(start.getUTCMinutes())}Z.jsonl`;

function startFromActiveName(name) {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})Z\.jsonl$/.exec(name);
  return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5])) : null;
}

function sealedPaths(s, start) {
  const base = path.join(s.dir, "sealed", "hosts", s.hostId, String(start.getUTCFullYear()), pad(start.getUTCMonth() + 1), pad(start.getUTCDate()));
  const stem = `${pad(start.getUTCHours())}${pad(start.getUTCMinutes())}`;
  return { dir: base, segment: path.join(base, `${stem}.jsonl`), manifest: path.join(base, `${stem}.manifest.json`) };
}

function ensureDirs(s) {
  fs.mkdirSync(path.join(s.dir, "active"), { recursive: true, mode: 0o750 });
}

// Builds the ledger record from a log line. Verified identity comes from the
// router's own authentication (tenantId/deploymentId/authTokenId); what the
// caller merely claims is kept separately under `claimed`.
export function toLedgerEvent(line, hostId, identity = {}) {
  const t = line.tokens || {};
  return {
    schema: SCHEMA,
    eventId: crypto.randomUUID(),
    ts: line["timestamp-utc"],
    hostId,
    kind: line.logtype,
    correlationId: line.correlationId ?? null,
    attempt: line.attempt ?? null,
    tenantId: line.tenantId ?? identity.tenantId ?? null,
    deploymentId: line.deploymentId ?? identity.deploymentId ?? null,
    authTokenId: line.authTokenId ?? null,
    claimed: { agentGroup: line.agentGroup ?? null, sessionId: line.sessionId ?? null },
    model: line.model ?? null,
    upstreamModel: line.upstreamModel ?? null,
    provider: line.endpoint ?? null,
    status: line.status ?? (line.logtype === "retry_failure" ? "error" : null),
    errorCode: line.errorCode ?? null,
    ttftMs: line.ttftMs ?? null,
    ttcMs: line.ttcMs ?? null,
    tokens: line.tokens ? {
      input: t.inputTokens ?? 0, cacheRead: t.cacheReadInputTokens ?? 0,
      cacheCreation: t.cacheCreationInputTokens ?? 0, output: t.outputTokens ?? 0,
    } : null,
    costUsdEstimated: line.costUsd ?? null,
  };
}

// Called for every router log line; only inference outcomes become ledger events.
// Never throws: a ledger fault must not break a response that already happened.
// (Failures go to stderr; a strict "refuse service when the ledger is down"
// mode is not implemented.)
export function recordLedger(line, config, now = new Date()) {
  if (!LEDGER_LOGTYPES.has(line.logtype)) return;
  try {
    const s = ledgerSettings(config);
    if (!s) return;
    ensureDirs(s);
    const file = path.join(s.dir, "active", activeName(segmentStart(now, s.segmentMinutes)));
    fs.appendFileSync(file, JSON.stringify(toLedgerEvent(line, s.hostId, s.identity)) + "\n", { mode: 0o640 });
  } catch (err) {
    console.error(`ledger write failed: ${err.message}`);
  }
}

// Drops a trailing partial line (crash mid-write). Returns bytes dropped.
function repairTail(file) {
  const buf = fs.readFileSync(file);
  if (buf.length === 0 || buf[buf.length - 1] === 0x0a) return 0;
  const cut = buf.lastIndexOf(0x0a) + 1; // 0 if the whole file is one partial line
  fs.truncateSync(file, cut);
  return buf.length - cut;
}

function seal(s, name, now) {
  const start = startFromActiveName(name);
  const file = path.join(s.dir, "active", name);
  const dropped = repairTail(file);
  const data = fs.readFileSync(file);
  if (data.length === 0) { fs.unlinkSync(file); return null; }
  const fd = fs.openSync(file, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  const out = sealedPaths(s, start);
  if (fs.existsSync(out.segment)) throw new Error(`refusing to overwrite sealed segment ${out.segment}`);
  fs.mkdirSync(out.dir, { recursive: true, mode: 0o750 });
  const manifest = {
    schema: SCHEMA, hostId: s.hostId, segmentStartUtc: start.toISOString(),
    segmentMinutes: s.segmentMinutes, eventCount: data.toString("utf8").trim().split("\n").length,
    bytes: data.length, sha256: crypto.createHash("sha256").update(data).digest("hex"),
    sealedAt: now.toISOString(), droppedPartialBytes: dropped,
  };
  // Manifest first, segment last: a visible segment is a complete one.
  const mtmp = `${out.manifest}.${process.pid}.tmp`;
  fs.writeFileSync(mtmp, JSON.stringify(manifest, null, 2) + "\n", { mode: 0o440 });
  fs.renameSync(mtmp, out.manifest);
  fs.chmodSync(file, 0o440);
  fs.renameSync(file, out.segment); // same filesystem: atomic
  return out.segment;
}

// Seals every active segment whose period has ended. Returns sealed paths.
export function sealDue(config, now = new Date()) {
  const s = ledgerSettings(config);
  if (!s) return [];
  const activeDir = path.join(s.dir, "active");
  if (!fs.existsSync(activeDir)) return [];
  const currentStart = segmentStart(now, s.segmentMinutes).getTime();
  const sealed = [];
  for (const name of fs.readdirSync(activeDir).sort()) {
    const start = startFromActiveName(name);
    if (!start || start.getTime() >= currentStart) continue;
    const p = seal(s, name, now);
    if (p) sealed.push(p);
  }
  return sealed;
}

// At startup: seal finished periods and repair the tail of the current one.
export function recoverOnStartup(config, now = new Date()) {
  const s = ledgerSettings(config);
  if (!s) return { sealed: [] };
  const sealed = sealDue(config, now);
  const activeDir = path.join(s.dir, "active");
  if (fs.existsSync(activeDir)) for (const name of fs.readdirSync(activeDir)) repairTail(path.join(activeDir, name));
  return { sealed };
}

// Checks every sealed segment against its manifest. Returns { checked, problems }.
export function verifySealed(dir) {
  const root = path.join(path.resolve(dir), "sealed", "hosts");
  const problems = [];
  let checked = 0;
  const walk = (d) => {
    for (const e of fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }) : []) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".jsonl")) {
        checked++;
        const mf = p.replace(/\.jsonl$/, ".manifest.json");
        if (!fs.existsSync(mf)) { problems.push(`${p}: no manifest`); continue; }
        const m = JSON.parse(fs.readFileSync(mf, "utf8"));
        const data = fs.readFileSync(p);
        if (data.length !== m.bytes) problems.push(`${p}: size ${data.length} != manifest ${m.bytes}`);
        if (crypto.createHash("sha256").update(data).digest("hex") !== m.sha256) problems.push(`${p}: sha256 mismatch`);
        const lines = data.toString("utf8").trim().split("\n");
        if (lines.length !== m.eventCount) problems.push(`${p}: ${lines.length} events != manifest ${m.eventCount}`);
        const ids = new Set();
        for (const l of lines) {
          try { const id = JSON.parse(l).eventId; if (!id || ids.has(id)) problems.push(`${p}: missing or duplicate eventId`); ids.add(id); }
          catch { problems.push(`${p}: line is not JSON`); }
        }
      }
    }
  };
  walk(root);
  return { checked, problems };
}
