// `prefixrouter context`: where the request bytes go, per segment, joined with the real token counts
// the provider reported for the same requests. Units are ceil(bytes/4) (see breakdown.js), so
// "tokens per unit" is a per-model calibration of that ballpark.
import { contextRows } from "./db.js";

const line = (c) => `| ${c.join(" | ")} |`;
const table = (head, rows) => [line(head), line(head.map(() => "---")), ...rows.map(line)].join("\n");
const sum = (a) => a.reduce((s, x) => s + x, 0);
const promptTokens = (r) => r.inputTokens + r.cacheReadInputTokens + r.cacheCreationInputTokens; // whole prompt, cached or not

export function contextReport({ days = 7, session, model, requests = 0 } = {}) {
  const since = new Date(Date.now() - (days - 1) * 864e5).toISOString().slice(0, 10);
  const rows = contextRows(since, { session, model }).map((r) => ({ ...r, seg: JSON.parse(r.segments) }));
  if (!rows.length) return "No requests with a context breakdown in range.";

  const totals = {};
  for (const r of rows) for (const [k, n] of Object.entries(r.seg)) totals[k] = (totals[k] ?? 0) + n;
  const all = sum(rows.map((r) => r.totalUnits));
  const segTable = table(
    ["segment", "units", "share", "avg/request"],
    Object.entries(totals).sort((a, b) => b[1] - a[1]).map(([k, n]) => [k, n, `${((100 * n) / all).toFixed(1)}%`, Math.round(n / rows.length)]),
  );

  // One row per route (what the caller asked for -> provider -> upstream model), with the real tokens per
  // estimate unit -- only requests whose response reported usage count toward the token columns
  const routes = {};
  for (const r of rows) (routes[`${r.requestedModel ?? ""}\t${r.endpoint ?? ""}\t${r.simple ?? ""}\t${r.model ?? ""}`] ??= []).push(r);
  const calib = table(
    ["requested", "provider", "model", "upstream", "requests", "est units (avg)", "prompt tokens (avg)", "tokens/unit", "output tokens (avg)"],
    Object.entries(routes).map(([k, rs]) => {
      const u = rs.filter((r) => r.hasUsage);
      const tok = sum(u.map(promptTokens));
      return [...k.split("\t"), rs.length, Math.round(sum(rs.map((r) => r.totalUnits)) / rs.length),
        u.length ? Math.round(tok / u.length) : "", u.length ? (tok / sum(u.map((r) => r.totalUnits))).toFixed(2) : "", u.length ? Math.round(sum(u.map((r) => r.outputTokens)) / u.length) : ""];
    }),
  );

  const parts = [`${rows.length} requests since ${since}${session ? `, session ${session}` : ""}${model ? `, matching ${model}` : ""}; 1 unit = ceil(bytes/4)`, "", segTable];
  parts.push("", calib);
  if (requests > 0) {
    const names = Object.keys(totals).sort((a, b) => totals[b] - totals[a]);
    parts.push("", table(["time (UTC)", "session", "requested", "provider", "model", "total", ...names, "prompt tok", "out tok"],
      rows.slice(-requests).map((r) => [r.ts.slice(5, 19), r.sessionId ?? "", r.requestedModel ?? "", r.endpoint ?? "", r.simple ?? r.model, r.totalUnits, ...names.map((n) => r.seg[n] ?? ""), r.hasUsage ? promptTokens(r) : "", r.hasUsage ? r.outputTokens : ""])));
  }
  return parts.join("\n");
}
