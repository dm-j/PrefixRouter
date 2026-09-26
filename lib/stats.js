// `prefixrouter stats`: aggregate usage.db into a Markdown table on stdout.
// Optional prices.json (repo root), USD per million tokens keyed by model:
//   { "accounts/fireworks/models/gpt-oss-120b": { "input": 0.15, "cacheRead": 0.07, "cacheWrite": 0, "output": 0.6 } }
// Priced models get cost by category; unpriced fall back to the costUsd the log carried.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eventsSince, importJsonl } from "./db.js";

const pct = (s, p) => (s.length ? s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)] : null);
const avg = (a) => (a.length ? Math.round(a.reduce((s, x) => s + x, 0) / a.length) : null);
const usd = (n) => (n == null ? "" : n.toFixed(4));

export function statsTable({ days = 7, by = "day,endpoint,model" } = {}) {
  importJsonl(); // ponytail: re-reads retained JSONL each run (cheap, idempotent); drop once JSONL isn't the only source
  let prices = {};
  try {
    prices = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "prices.json"), "utf8"));
  } catch { /* optional */ }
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
    const p = prices[e.model];
    r.cost += p
      ? (e.inputTokens * (p.input || 0) + e.cacheReadInputTokens * (p.cacheRead ?? p.input ?? 0) +
         e.cacheCreationInputTokens * (p.cacheWrite ?? p.input ?? 0) + e.outputTokens * (p.output || 0)) / 1e6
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
