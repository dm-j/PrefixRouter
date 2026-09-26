// `prefixrouter stats`: aggregate usage.db into a Markdown table on stdout.
// Cost uses the rates stamped on each row when it was recorded (see db.js / prices.json);
// { reprice: true } (--reprice) recosts everything at today's prices.json instead.
// Unpriced rows fall back to the costUsd the log carried.
import { eventsSince, importJsonl, rates, stampMissing } from "./db.js";

const pct = (s, p) => (s.length ? s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)] : null);
const avg = (a) => (a.length ? Math.round(a.reduce((s, x) => s + x, 0) / a.length) : null);
const usd = (n) => (n == null ? "" : n.toFixed(4));

export function statsTable({ days = 7, by = "day,endpoint,model", reprice = false } = {}) {
  importJsonl(); // ponytail: re-reads retained JSONL each run (cheap, idempotent); drop once JSONL isn't the only source
  stampMissing();
  const cols = by.split(",");
  const since = new Date(Date.now() - (days - 1) * 864e5).toISOString().slice(0, 10);

  const g = {};
  for (const e of eventsSince(since)) {
    e.simple ||= e.model; // rule's simpleName, else the raw upstream model
    const k = cols.map((c) => e[c]).join("\t");
    const r = (g[k] ??= { key: cols.map((c) => e[c]), reqs: 0, ok: 0, fail: 0, retries: 0, n: 0, in: 0, cr: 0, cw: 0, out: 0, cost: 0, ttc: [], ttft: [] });
    if (e.logtype === "retry_failure") { r.retries++; continue; }
    r.reqs++;
    if (e.status >= 400) r.fail++; else r.ok++;
    if (e.ttcMs != null) r.ttc.push(e.ttcMs);
    if (e.ttftMs != null) r.ttft.push(e.ttftMs);
    r.n += e.hasUsage;
    r.in += e.inputTokens; r.cr += e.cacheReadInputTokens; r.cw += e.cacheCreationInputTokens; r.out += e.outputTokens;
    const p = reprice ? rates(e.model) : e.priceIn == null ? null : { in: e.priceIn, cr: e.priceCacheRead, cw: e.priceCacheWrite, out: e.priceOut };
    r.cost += p
      ? (e.inputTokens * p.in + e.cacheReadInputTokens * p.cr + e.cacheCreationInputTokens * p.cw + e.outputTokens * p.out) / 1e6
      : e.costUsd;
  }

  const head = [...cols, "reqs", "ok", "fail", "retries", "uncachedIn", "cachedIn", "out", "cacheShare", "avgCached/req", "avgUncached/req", "avgMs", "p50Ms", "p95Ms", "p95TtftMs", "costUsd"];
  const rows = Object.values(g).sort((a, b) => (a.key.join() < b.key.join() ? -1 : 1)).map((r) => {
    const unc = r.in + r.cw, tot = unc + r.cr, n = r.n || 1;
    const ttc = r.ttc.sort((a, b) => a - b), ttft = r.ttft.sort((a, b) => a - b);
    return [...r.key, r.reqs, r.ok, r.fail, r.retries, unc, r.cr, r.out, tot ? (r.cr / tot).toFixed(3) : "",
      Math.round(r.cr / n), Math.round(unc / n), avg(ttc) ?? "", pct(ttc, 0.5) ?? "", pct(ttc, 0.95) ?? "", pct(ttft, 0.95) ?? "", usd(r.cost)];
  });
  const line = (c) => `| ${c.join(" | ")} |`;
  return [line(head), line(head.map(() => "---")), ...rows.map(line)].join("\n");
}
