#!/usr/bin/env node
// Daily rollup: logs/YYYY-MM-DD.jsonl -> logs/daily.jsonl, one row per
// day x endpoint x upstreamModel. Raw token counts are kept so any price sheet
// can be applied later. Idempotent: re-running a day replaces its rows.
// Usage: node rollup.js [--dir <logs>] [YYYY-MM-DD ...]   (default: every raw day)
//
// Optional prices.json beside this file, USD per million tokens, keyed by upstreamModel:
//   { "accounts/fireworks/models/gpt-oss-120b": { "input": 0.15, "cacheRead": 0.07, "cacheWrite": 0, "output": 0.6 } }
// Priced models get cost by category (costInput/costCacheRead/costCacheWrite/costOutput) and
// costUsd = their sum; unpriced models fall back to whatever costUsd the request log carried.
// ponytail: p50/p95 are per-day and cannot be re-aggregated across days; keep raw logs if you need that.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const di = args.indexOf("--dir");
const dir = di >= 0 ? args.splice(di, 2)[1] : path.join(here, "logs");
const out = path.join(dir, "daily.jsonl");
const days = args.length ? args : fs.readdirSync(dir).filter((f) => /^\d{4}-\d\d-\d\d\.jsonl$/.test(f)).map((f) => f.slice(0, 10));
let prices = {};
try { prices = JSON.parse(fs.readFileSync(path.join(here, "prices.json"), "utf8")); } catch { /* optional */ }

const pct = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)] : null);
const round = (n, d = 4) => (n == null ? null : Math.round(n * 10 ** d) / 10 ** d);

const groups = {};
for (const day of days) {
  const file = path.join(dir, `${day}.jsonl`);
  if (!fs.existsSync(file)) continue;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.logtype !== "request-stats" && e.logtype !== "retry_failure") continue;
    const model = e.upstreamModel ?? e.model;
    const g = (groups[`${day}|${e.endpoint}|${model}`] ??= {
      day, endpoint: e.endpoint, model, reqs: 0, successes: 0, failures: 0, retries: 0, reqsWithUsage: 0,
      inputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0, loggedCost: 0, ttc: [], ttft: [],
    });
    if (e.logtype === "retry_failure") { g.retries++; continue; }
    g.reqs++;
    if (e.status >= 400) g.failures++; else g.successes++;
    if (e.ttcMs != null) g.ttc.push(e.ttcMs);
    if (e.ttftMs != null) g.ttft.push(e.ttftMs);
    g.loggedCost += e.costUsd || 0;
    if (e.tokens) {
      g.reqsWithUsage++;
      for (const k of ["inputTokens", "cacheReadInputTokens", "cacheCreationInputTokens", "outputTokens"]) g[k] += e.tokens[k] || 0;
    }
  }
}

const rows = Object.values(groups).map((g) => {
  const ttc = g.ttc.sort((a, b) => a - b), ttft = g.ttft.sort((a, b) => a - b);
  const avg = (a) => round(a.reduce((s, x) => s + x, 0) / (a.length || 1), 1);
  const cached = g.cacheReadInputTokens, uncached = g.inputTokens + g.cacheCreationInputTokens;
  const n = g.reqsWithUsage || 1;
  const r = {
    day: g.day, endpoint: g.endpoint, model: g.model,
    reqs: g.reqs, successes: g.successes, failures: g.failures, retries: g.retries,
    uncachedInputTokens: g.inputTokens, cacheReadInputTokens: cached,
    cacheCreationInputTokens: g.cacheCreationInputTokens, outputTokens: g.outputTokens,
    cacheShare: cached + uncached ? round(cached / (cached + uncached)) : null,
    avgCachedTokensPerReq: Math.round(cached / n), avgUncachedTokensPerReq: Math.round(uncached / n),
    avgLatencyMs: avg(ttc), p50LatencyMs: pct(ttc, 0.5), p95LatencyMs: pct(ttc, 0.95),
    avgTtftMs: avg(ttft), p50TtftMs: pct(ttft, 0.5), p95TtftMs: pct(ttft, 0.95),
  };
  const p = prices[g.model];
  if (p) {
    r.costInput = round((g.inputTokens * (p.input || 0)) / 1e6, 6);
    r.costCacheRead = round((cached * (p.cacheRead ?? p.input ?? 0)) / 1e6, 6);
    r.costCacheWrite = round((g.cacheCreationInputTokens * (p.cacheWrite ?? p.input ?? 0)) / 1e6, 6);
    r.costOutput = round((g.outputTokens * (p.output || 0)) / 1e6, 6);
    r.costUsd = round(r.costInput + r.costCacheRead + r.costCacheWrite + r.costOutput, 6);
  } else r.costUsd = round(g.loggedCost, 6);
  return r;
});

// keep existing rows for days we did not recompute
const redone = new Set(rows.map((r) => r.day));
const kept = fs.existsSync(out)
  ? fs.readFileSync(out, "utf8").split("\n").filter(Boolean).filter((l) => !redone.has(JSON.parse(l).day))
  : [];
const all = [...kept, ...rows.map((r) => JSON.stringify(r))].sort();
fs.writeFileSync(out, all.join("\n") + "\n");
console.log(`rolled up ${redone.size} day(s) -> ${out} (${all.length} rows)`);
