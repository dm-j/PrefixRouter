#!/usr/bin/env node
// Daily rollup: logs/YYYY-MM-DD.jsonl -> logs/daily.jsonl, one row per
// day x endpoint x upstreamModel. Raw token counts (not just cost) are kept so
// any price sheet can be applied later. Idempotent: re-running a day replaces its rows.
// Usage: node rollup.js [--dir <logs>] [YYYY-MM-DD ...]   (default: every raw day)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const di = args.indexOf("--dir");
const dir = di >= 0 ? args.splice(di, 2)[1] : path.join(path.dirname(fileURLToPath(import.meta.url)), "logs");
const out = path.join(dir, "daily.jsonl");
const days = args.length ? args : fs.readdirSync(dir).filter((f) => /^\d{4}-\d\d-\d\d\.jsonl$/.test(f)).map((f) => f.slice(0, 10));

const rows = {};
for (const day of days) {
  const file = path.join(dir, `${day}.jsonl`);
  if (!fs.existsSync(file)) continue;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.logtype !== "request-stats") continue;
    const r = (rows[`${day}|${e.endpoint}|${e.upstreamModel}`] ??= {
      day, endpoint: e.endpoint, model: e.upstreamModel,
      reqs: 0, reqsWithUsage: 0, errors: 0, inputTokens: 0, outputTokens: 0,
      cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUsd: 0, ttftMsSum: 0, ttcMsSum: 0,
    });
    r.reqs++;
    if (e.status >= 400) r.errors++;
    r.ttftMsSum += e.ttftMs || 0;
    r.ttcMsSum += e.ttcMs || 0;
    r.costUsd += e.costUsd || 0;
    if (e.tokens) {
      r.reqsWithUsage++;
      for (const k of ["inputTokens", "outputTokens", "cacheReadInputTokens", "cacheCreationInputTokens"]) r[k] += e.tokens[k] || 0;
    }
  }
}

// keep existing rows for days we did not recompute
const redone = new Set(Object.values(rows).map((r) => r.day));
const kept = fs.existsSync(out)
  ? fs.readFileSync(out, "utf8").split("\n").filter(Boolean).filter((l) => !redone.has(JSON.parse(l).day))
  : [];
const all = [...kept, ...Object.values(rows).map((r) => JSON.stringify(r))].sort();
fs.writeFileSync(out, all.join("\n") + "\n");
console.log(`rolled up ${redone.size} day(s) -> ${out} (${all.length} rows)`);
