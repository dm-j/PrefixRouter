// `prefixrouter stats` / `burn`: aggregate usage.db into Markdown tables on stdout.
// creditUsd = each request valued at the price record covering its day for its provider_model
// (see db.js), or the costUsd the log carried when there is none. costUsd = what you are billed:
// the same for per-token providers, but for a provider on a flat-fee plan (subscriptions table)
// each day's share of the fee (fee / days in month) is split across that day's requests in
// proportion to their credit, so a plan provider's monthly cost is exactly its fee. Idle plan
// days are reported as unused fee. `burn` compares daily credit to monthly_credit / 30.
// Rows are grouped by friendly model name (models.name) + provider (endpoint) by default; the raw
// upstream model string(s) are an info column at the end. Rows recorded before a rule had a
// simpleName are named by looking their upstream model up in the current config's rules
// (only when their provider_model is first created).
import { eventsSince, importJsonl, linkLegacyEvents, listSubscriptions, priceLookup, seedPrices, subscriptionLookup } from "./db.js";
import { loadConfig } from "./config.js";

const pct = (s, p) => (s.length ? s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)] : null);
const avg = (a) => (a.length ? Math.round(a.reduce((s, x) => s + x, 0) / a.length) : null);
const usd = (n) => (n == null ? "" : n.toFixed(4));
const line = (c) => `| ${c.join(" | ")} |`;
const table = (head, rows) => [line(head), line(head.map(() => "---")), ...rows.map(line)].join("\n");
const daysInMonth = (day) => { const [y, m] = day.split("-").map(Number); return new Date(Date.UTC(y, m, 0)).getUTCDate(); };
const dayList = (from, to) => { const out = []; for (let t = Date.parse(from); t <= Date.parse(to); t += 864e5) out.push(new Date(t).toISOString().slice(0, 10)); return out; };

function loadEvents(days) {
  const simpleOf = {};
  for (const r of loadConfig().rules) if (r.simpleName && r.rewriteModel) simpleOf[r.rewriteModel] = r.simpleName;
  linkLegacyEvents(simpleOf);
  importJsonl(simpleOf); // ponytail: re-reads retained JSONL each run (cheap, idempotent); drop once JSONL isn't the only source
  seedPrices();
  const price = priceLookup(), sub = subscriptionLookup();
  const today = new Date().toISOString().slice(0, 10);
  const since = new Date(Date.now() - (days - 1) * 864e5).toISOString().slice(0, 10);
  const events = eventsSince(since);
  const total = {}, count = {}; // per provider+day: credit sum, request count
  for (const e of events) {
    e.simple = e.modelName || e.simple || e.model;
    if (e.logtype === "retry_failure") continue;
    const p = e.provider_model_id && price(e.provider_model_id, e.day);
    e.credit = p
      ? (e.inputTokens * p.in + e.cacheReadInputTokens * p.cr + e.cacheCreationInputTokens * p.cw + e.outputTokens * p.out) / 1e6
      : e.costUsd;
    const k = `${e.endpoint}\t${e.day}`;
    total[k] = (total[k] ?? 0) + e.credit;
    count[k] = (count[k] ?? 0) + 1;
  }
  for (const e of events) {
    if (e.logtype === "retry_failure") continue;
    const s = sub(e.endpoint, e.day), k = `${e.endpoint}\t${e.day}`;
    e.cost = s ? (s.fee / daysInMonth(e.day)) * (total[k] > 0 ? e.credit / total[k] : 1 / count[k]) : e.credit;
  }
  const providers = [...new Set(listSubscriptions().map((s) => s.provider))];
  return { events, since, today, sub, total, count, providers };
}

// Fee share of plan days with no requests at all, per plan provider.
function unusedFee({ since, today, sub, count, providers }) {
  return providers.map((provider) => {
    let fee = 0, n = 0;
    for (const day of dayList(since, today)) {
      const s = sub(provider, day);
      if (s && !count[`${provider}\t${day}`]) { fee += s.fee / daysInMonth(day); n++; }
    }
    return { provider, fee, n };
  }).filter((u) => u.n);
}

// Daily credit vs budget (monthly_credit / 30) for each plan provider that has a credit allowance.
// "Over" = credit over the last 7 complete days (today is partial, excluded) exceeds their budget.
function burn({ since, today, sub, total, providers }) {
  return providers.map((provider) => {
    const rows = [];
    let started = false;
    for (const day of dayList(since, today)) {
      const s = sub(provider, day);
      if (total[`${provider}\t${day}`] != null) started = true; // don't count days before the first traffic as idle
      if (s?.credit && started) rows.push({ day, credit: total[`${provider}\t${day}`] ?? 0, budget: s.credit / 30 });
    }
    const done = rows.filter((r) => r.day < today), last7 = done.slice(-7);
    const sum = (a, f) => a.reduce((t, r) => t + r[f], 0);
    let streak = 0;
    for (let i = done.length - 1; i >= 0 && done[i].credit > done[i].budget; i--) streak++;
    return { provider, rows, last7: last7.length, avg7: last7.length ? sum(last7, "credit") / last7.length : 0,
      budget: last7.length ? sum(last7, "budget") / last7.length : 0, streak, over: last7.length > 0 && sum(last7, "credit") > sum(last7, "budget") };
  }).filter((b) => b.rows.length);
}

// Days a monthly credit (budget * 30) lasts at `credit` per day; 30 = exactly on budget.
const lasts = (budget, credit) => (credit > 0 ? (budget * 30) / credit : Infinity);
const days1 = (n) => (n === Infinity ? "∞" : n.toFixed(1));

const burnLine = (b) => `${b.provider}: ${b.last7}-day average $${b.avg7.toFixed(2)}/day vs budget $${b.budget.toFixed(2)}/day (${b.budget ? Math.round((100 * b.avg7) / b.budget) : 0}%), ${b.streak} day${b.streak === 1 ? "" : "s"} in a row over — ${b.over ? "OVER BUDGET" : "ok"}; at that rate the $${(b.budget * 30).toFixed(0)} credit lasts ${days1(lasts(b.budget, b.avg7))} days`;

export function statsTable({ days = 7, by = "day,simple,endpoint" } = {}) {
  const ctx = loadEvents(days);
  const cols = by.split(",");
  const g = {};
  for (const e of ctx.events) {
    const k = cols.map((c) => e[c]).join("\t");
    const r = (g[k] ??= { key: cols.map((c) => e[c]), models: new Set(), reqs: 0, ok: 0, fail: 0, retries: 0, n: 0, in: 0, cr: 0, cw: 0, out: 0, credit: 0, cost: 0, ttc: [], ttft: [] });
    if (e.model) r.models.add(e.model);
    if (e.logtype === "retry_failure") { r.retries++; continue; }
    r.reqs++;
    if (e.status >= 400) r.fail++; else r.ok++;
    if (e.ttcMs != null) r.ttc.push(e.ttcMs);
    if (e.ttftMs != null) r.ttft.push(e.ttftMs);
    r.n += e.hasUsage;
    r.in += e.inputTokens; r.cr += e.cacheReadInputTokens; r.cw += e.cacheCreationInputTokens; r.out += e.outputTokens;
    r.credit += e.credit;
    r.cost += e.cost;
  }

  const head = [...cols, "reqs", "ok", "fail", "retries", "uncachedIn", "cachedIn", "out", "cacheShare", "avgCached/req", "avgUncached/req", "avgMs", "p50Ms", "p95Ms", "p95TtftMs", "creditUsd", "costUsd", ...(cols.includes("model") ? [] : ["upstreamModel"])];
  const rows = Object.values(g).sort((a, b) => (a.key.join() < b.key.join() ? -1 : 1)).map((r) => {
    const unc = r.in + r.cw, tot = unc + r.cr, n = r.n || 1;
    const ttc = r.ttc.sort((a, b) => a - b), ttft = r.ttft.sort((a, b) => a - b);
    return [...r.key, r.reqs, r.ok, r.fail, r.retries, unc, r.cr, r.out, tot ? (r.cr / tot).toFixed(3) : "",
      Math.round(r.cr / n), Math.round(unc / n), avg(ttc) ?? "", pct(ttc, 0.5) ?? "", pct(ttc, 0.95) ?? "", pct(ttft, 0.95) ?? "", usd(r.credit), usd(r.cost), ...(cols.includes("model") ? [] : [[...r.models].join(", ")])];
  });
  const notes = [
    ...unusedFee(ctx).map((u) => `unused ${u.provider} plan fee: $${u.fee.toFixed(4)} over ${u.n} idle day${u.n === 1 ? "" : "s"} (not in costUsd above)`),
    ...burn(ctx).filter((b) => b.over).map((b) => `WARNING ${burnLine(b)}`),
  ];
  return [table(head, rows), ...(notes.length ? ["", ...notes] : [])].join("\n");
}

// Returns { text, over }: `over` is true if any plan provider is over budget (for a nonzero exit code).
export function burnReport({ days = 14 } = {}) {
  const b = burn(loadEvents(Math.max(days, 8)));
  if (!b.length) return { text: "no plan provider with a monthly credit (see: prefixrouter subscription add)", over: false };
  const rows = b.flatMap((x) => x.rows.map((r) => [r.day, x.provider, usd(r.credit), usd(r.budget), `${Math.round((100 * r.credit) / r.budget)}%`, days1(lasts(r.budget, r.credit)), r.credit > r.budget ? "over" : ""]));
  return { text: [table(["day", "provider", "creditUsd", "budgetUsd", "%budget", "creditLastsDays", ""], rows), "", ...b.map(burnLine)].join("\n"), over: b.some((x) => x.over) };
}
