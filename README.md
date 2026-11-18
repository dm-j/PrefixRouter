# PrefixRouter

A small local HTTP router that speaks the Anthropic Messages API (`/v1/messages`) and forwards each request to a different upstream based on the model name's prefix — converting between Anthropic's and OpenAI's request/response shapes when the upstream needs it.

Point any Anthropic-API client (e.g. `ANTHROPIC_BASE_URL=http://localhost:8787`) at it, and route `anthropic/claude-...` to the real Anthropic API, `openai/gpt-...` to OpenAI, `ollama/llama3` to a local Ollama instance, all from one endpoint — without the client knowing or caring which upstream shape each one actually speaks.

**For an agent that just needs to learn how to use a running instance**: `GET /readme` (or `GET /`) on the router returns this file plus the live endpoint/rule configuration of that instance — no other instructions needed beyond the base URL.

## Why

Tools built against the Anthropic API (agents, CLIs, IDE integrations) usually can't talk to OpenAI-shaped or Ollama-shaped backends directly. PrefixRouter sits in front of them, dispatches by model-name prefix, and only pays the cost of request/response translation when the target actually needs it.

## Quickstart

```bash
npm install    # no dependencies today, but keeps this future-proof
export ANTHROPIC_API_KEY=sk-ant-...
export OPENAI_API_KEY=sk-...
./prefixrouter serve
```

First run auto-creates `config.json` (gitignored) from the tracked `config.default.json`, which ships with `anthropic/*`, `openai/*`, `ollama/*`, and `lmstudio/*` already configured. Then:

```bash
curl -X POST http://localhost:8787/v1/messages \
  -H 'content-type: application/json' \
  -d '{"model":"ollama/llama3","max_tokens":100,"messages":[{"role":"user","content":"hi"}]}'
```

## How routing works

Config has two parts:

- **`endpoints`** — named upstreams: a `target` URL, which request `shapes` the upstream accepts natively (`"anthropic"`, `"openai"`, or both), optional credentials (`apiKeyEnv` or `apiKey`), and an optional `mimeTypes` capability allowlist (see below).
- **`rules`** — an ordered list mapping a `match` pattern (exact model name, or `prefix/*` wildcard) to an `endpoint` name.

```json
{
  "endpoints": {
    "anthropic": { "target": "https://api.anthropic.com", "shapes": ["anthropic"], "apiKeyEnv": "ANTHROPIC_API_KEY" },
    "ollama":    { "target": "http://localhost:11434",     "shapes": ["anthropic", "openai"] }
  },
  "rules": [
    { "match": "anthropic/*", "endpoint": "anthropic", "stripPrefix": true },
    { "match": "ollama/*",    "endpoint": "ollama",     "stripPrefix": true }
  ]
}
```

**Rules are matched top to bottom; the first match wins.** Put more specific rules above broader ones (e.g. an exact-model override above a `prefix/*` wildcard for the same prefix).

**Shape handling**: incoming requests are always Anthropic-shaped. If the resolved endpoint's `shapes` includes `"anthropic"`, the request is forwarded as-is — no translation, and it works for *any* API path, not just `/v1/messages` (embeddings, rerank, or anything else the provider exposes). If only `"openai"` is listed, the router converts the request to OpenAI's Chat Completions shape, calls `/v1/chat/completions`, and converts the response back — including streaming responses, tool calls, and tool results.

**Model name rewriting** (per rule, pick at most one):

| Option | Example | Result |
|---|---|---|
| *(none)* | `ollama/llama3` | `ollama/llama3` (unchanged) |
| `stripPrefix: true` | `ollama/llama3` | `llama3` |
| `replacePrefix: "foo/"` | `ollama/llama3` | `foo/llama3` |
| `rewriteModel: "llama3:latest"` | `ollama/llama3` | `llama3:latest` (always) |

**Per-rule credentials**: a rule can override its endpoint's `apiKey`/`apiKeyEnv`, so one endpoint definition can be reused with different accounts for different prefixes.

**`extraBody`** (per rule, OpenAI-shape endpoints only) — an object merged onto every outgoing request body for this rule, letting one physical backend be addressed under multiple prefixes with different generation behavior. E.g. `lmstudio-qwen/*` targets the same `lmstudio` endpoint as `lmstudio/*` but adds `{"enable_thinking": false}` to suppress Qwen3's chain-of-thought output — no separate endpoint needed just to vary a request flag.

## Content capability + fallback routing

Not every model behind an endpoint can see every content type a caller might send — a genuinely text-only model asked to look at an image is the case this covers. It's about the specific model configured for a rule, not the endpoint's provider in general: vision support varies model-to-model even behind the same endpoint (e.g. many but not all Ollama models), so only declare `mimeTypes` for a rule/endpoint whose actual model you know lacks it. Two config fields handle this:

- **`mimeTypes`** (per endpoint) — an allowlist of the content types this endpoint's model can actually handle, same `type/*` wildcard convention as everything else here (`"text/*"`, `"image/png"`). **Omit it entirely and the endpoint is assumed to support everything** — this is opt-in, so existing configs are unaffected.
- **`fallback`** (per rule) — a full model string to reroute to, *only* when the incoming request carries content the matched endpoint's `mimeTypes` doesn't cover. The router re-runs the normal routing pipeline against that model string exactly as if the caller had requested it directly (including its own `stripPrefix`/`replacePrefix`/`rewriteModel`), so it's just another rule, not a special mode.

```json
{
  "endpoints": {
    "local-text-model": { "target": "http://localhost:11434", "shapes": ["openai"], "mimeTypes": ["text/*"] },
    "anthropic": { "target": "https://api.anthropic.com", "shapes": ["anthropic"] }
  },
  "rules": [
    { "match": "local/*", "endpoint": "local-text-model", "stripPrefix": true, "fallback": "anthropic/claude-haiku-4-5" },
    { "match": "anthropic/*", "endpoint": "anthropic", "stripPrefix": true }
  ]
}
```

With this config, `local/some-text-only-model` handles a plain-text request normally. A request whose content includes an `image` block (a direct attachment, or an image coming back through a `tool_result` — e.g. a `Read` tool result) instead reroutes to `anthropic/claude-haiku-4-5`, one hop, no chaining: if the fallback's own endpoint *also* can't cover the content (or doesn't resolve), the request forwards to the originally-matched endpoint anyway rather than failing or looping.

For a model that genuinely does support vision but is only reachable through the `"openai"` shape (e.g. Ollama's OpenAI-compatible endpoint), don't declare `mimeTypes` at all — `toOpenAIRequest` (`lib/translate.js`) already carries `image` content blocks through to OpenAI's `image_url` format, including images arriving via a `tool_result` (see below).

**No `fallback` configured and the content is unsupported** → the request fails immediately with a clear `400` naming the missing capability and which rule needs a `fallback`, instead of silently dropping the content and producing a confusing error from the upstream later.

## Model fallback chains

A rule can list a `chain` of full model strings instead of resolving to a single endpoint — tried left to right, each one going through the normal routing pipeline (its own rule, its own `stripPrefix`/etc.) exactly as if that model had been requested directly:

```json
{ "match": "smart/x", "endpoint": "fireworks", "chain": "fireworks/gpt-oss-20b=>ollama/gemma3:27b-cloud=>anthropic/claude-haiku-4-5" }
```

(`endpoint` is still required for config validity but is unused when `chain` is present.)

This is about **reachability**, not content capability — a different problem from `fallback` above, so the two are separate fields: `fallback` reroutes once, only when the request's content doesn't fit what the matched endpoint's model can see; `chain` tries however many links are listed, whenever a link is down, however that request's content shape does or doesn't matter for that particular link. A chain link is skipped straight away — no network call — if its endpoint can't handle the request's content either; that's not treated as an outage.

**Reachability state is global and shared**, not per-request: the router keeps an in-memory health record per model. The first time a request finds a link unreachable, it retries that link gently a couple of times, then gives up on it for *this* request and moves to the next link. Once a model has failed enough recent requests, it trips a circuit breaker — later requests (any caller) skip straight past it without paying the retry cost again, for a backoff window that grows (with jitter) each time a recovery probe still fails, capped at a maximum. A single success — including that recovery probe — fully closes the breaker.

Tune it via environment variables (e.g. in `.env`, loaded automatically on `prefixrouter serve`):

| Variable | Default | Meaning |
|---|---|---|
| `PREFIXROUTER_RETRY_ATTEMPTS` | `2` | Extra gentle retries on a link before giving up on it for this request |
| `PREFIXROUTER_RETRY_DELAY_MS` | `200` | Delay between those retries |
| `PREFIXROUTER_BREAKER_THRESHOLD` | `3` | Consecutive request-level failures before a model's breaker opens |
| `PREFIXROUTER_BACKOFF_BASE_MS` | `1000` | Initial backoff window once the breaker opens |
| `PREFIXROUTER_BACKOFF_MAX_MS` | `60000` | Backoff ceiling — it never waits longer than this between recovery probes |
| `PREFIXROUTER_BACKOFF_JITTER_MS` | `500` | Random jitter (0 to this many ms) added to each backoff window |

If every link in a chain is currently unreachable (or unresolvable, or all content-mismatched), the request fails with a `502` listing why each link was skipped. Health state lives only in memory — it resets on process restart, which is correct: a fresh process should re-probe everything once rather than trust stale state.

## Named model roles

A caller can be given a role name instead of a literal `provider/model` string, so that swapping which concrete model backs that role — after a deprecation, a price change, a quality regression — is a one-line edit here instead of a hunt through every place that ever hardcoded the old string.

Convention: any rule whose `match` is an **exact** `role/<name>` string (not a `role/*` wildcard) is a caller-facing alias. Give it a `rewriteModel` so it resolves to a real upstream model id:

```json
{ "match": "role/cheap-worker", "endpoint": "fireworks", "rewriteModel": "accounts/fireworks/models/gpt-oss-120b" }
```

A caller then sets `"model": "role/cheap-worker"` and never needs to know or care what's actually behind it. `GET /aliases` lists every currently-defined role and what it resolves to:

```bash
curl -s http://localhost:8787/aliases
```

```json
{
  "aliases": {
    "role/cheap-worker": {
      "endpoint": "fireworks",
      "target": "https://api.fireworks.ai/inference",
      "model": "accounts/fireworks/models/gpt-oss-120b"
    }
  }
}
```

This is the answer to "what model is actually backing X right now" — query it instead of keeping a second, driftable record (a doc, a vault note) of what a role currently means.

A role's `rewriteModel` can point at *another* role instead of a literal model id — resolution keeps re-matching the result against the rule list until it stops changing (8-hop cap, so a misconfigured cycle fails closed instead of hanging), so a role is free to alias to a role that switches provider entirely. Combined with `activeWindow` (below), this is how a caller-facing role can mean a completely different provider/model at different times of day:

```json
{ "match": "role/writer", "activeWindow": { "days": [1,2,3,4,5], "startUtc": 12, "endUtc": 18 }, "endpoint": "fireworks", "rewriteModel": "role/writer-peak" },
{ "match": "role/writer", "endpoint": "ollama", "rewriteModel": "role/writer-offpeak" },
{ "match": "role/writer-peak", "endpoint": "fireworks", "rewriteModel": "accounts/fireworks/models/gpt-oss-120b" },
{ "match": "role/writer-offpeak", "endpoint": "ollama", "rewriteModel": "deepseek-v4-flash:cloud" }
```

Callers always just set `"model": "role/writer"`; which pair of rules fires (and therefore which provider answers) depends on wall-clock time at request time. `GET /aliases` reports the fully-resolved terminal model, not the intermediate alias name.

**`activeWindow`** (per rule) — gates a rule to specific UTC hours/weekdays: `{ "days": [0-6, Sun=0], "startUtc": <hour>, "endUtc": <hour> }`. A rule outside its window is skipped as if it didn't match, falling through to the next rule with the same (or a broader) `match` pattern — so list the time-gated rule first and an unconditional rule of the same pattern after it as the default. `endUtc < startUtc` wraps past midnight UTC. Useful for anything that's priced or rate-limited differently by time of day (e.g. Ollama Cloud's weekday 12:00–18:00 UTC peak window) without needing to change config on a timer.

`/aliases` only ever shows the *current* mapping, though — it has no memory of what was tried before or how it went. Keep that history in `docs/alias-notes.md`, one section per role, noting what model backed it, for how long, and any quality observations — so a future swap decision isn't made blind.

## CLI

```
prefixrouter serve [--port 8787] [--host <address>]
prefixrouter list
prefixrouter endpoint add --name <name> --target <url> --shapes <anthropic|openai|anthropic,openai> [--api-key-env NAME] [--api-key KEY]
prefixrouter endpoint remove --name <name>
prefixrouter add --match <pattern> --endpoint <name> [--strip-prefix | --replace-prefix STR | --rewrite-model NAME]
prefixrouter remove --match <pattern>
```

`serve` listens on all interfaces unless told otherwise, so that containers and other machines can reach it. To restrict it, give `--host 127.0.0.1` (or a specific interface address), set `PREFIXROUTER_HOST`, or put `"host": "127.0.0.1"` in `config.json`. Precedence is flag, then environment, then config.

New rules are appended (lowest priority); reorder by editing `config.json`'s `rules` array directly.

## Running it as an always-on service (macOS)

```bash
./install-service.sh     # installs + starts a launchd LaunchAgent, runs at login, restarts if killed/crashed
./uninstall-service.sh    # stops and removes it
```

Logs go to `prefixrouter.log` in the project directory. launchd does not inherit your shell environment, so `ANTHROPIC_API_KEY`/`OPENAI_API_KEY` etc. won't reach the service unless you either bake them into the LaunchAgent plist yourself or (recommended) put the actual keys directly in `config.json`'s `apiKey` field instead of `apiKeyEnv`.

## Logging

Every request writes one JSON line to `logs/YYYY-MM-DD.jsonl` (gitignored). One file per calendar day, 5 days retained — older files are deleted automatically on the next request after rollover. All timestamps are **UTC**, and the field name says so explicitly (`timestamp-utc`) so it's never ambiguous or mistakable for local time. No message content is ever logged, only routing metadata:

```json
{"timestamp-utc":"2026-07-10T14:42:04.761Z","logtype":"request","level":2,"model":"ollama/kimi-k2.6:cloud","upstreamModel":"kimi-k2.6:cloud","endpoint":"ollama","target":"localhost:11434","requestBytes":512,"status":200,"durationMs":1234}
```

| Field | Meaning |
|---|---|
| `timestamp-utc` | UTC timestamp when the outcome was logged (after the upstream responded, errored, or timed out) |
| `logtype` | Event kind. Always `"request"` today, but the file is meant to hold heterogeneous event types over time — filter to one with `select(.logtype=="request")`, or leave unfiltered to examine across types |
| `level` | Numeric severity, higher = worse: `0` trace, `1` debug, `2` info, `3` warning, `4` error, `5` fatal. Derived automatically from `status` (2xx/3xx → info, `routing_error`/4xx → warning, `error`/5xx → error) — filter with `select(.level >= 3)` for "warning and worse" |
| `correlationId` | UUID generated per request by the router itself. Also echoed back to the caller as the `x-request-id` response header (and in the JSON `error` body on failures), so a client-side error can be matched to its exact log line |
| `sender-correlation-id` | Present only if the caller sent an `x-correlation-id` request header — their own ID for the request, recorded alongside ours rather than replacing it |
| `model` | Model name as the client sent it, prefix included (e.g. `ollama/llama3`) |
| `upstreamModel` | Model name actually sent upstream, after rule rewriting (`stripPrefix`/`replacePrefix`/`rewriteModel`) |
| `endpoint` | Rule's `endpoint` name from config (`anthropic`, `openai`, `ollama`, ...) |
| `target` | Upstream host only (`host:port` or `host`) — never a full URL, so no path/query leaks in |
| `requestBytes` | Byte length of the JSON body actually sent upstream |
| `status` | HTTP status from upstream, or `"error"` (fetch/timeout failure — see `error` field) or `"routing_error"` (no rule/endpoint matched — see `error` field) |
| `durationMs` | Time from just before the fetch to headers-received (or to the error/timeout) |
| `error` | Present only when `status` is `"error"` or `"routing_error"` — the failure message. A timeout looks like `upstream timeout after 90000ms` |

Each endpoint can set `timeoutMs` in `config.json` (default 120000) — a request that hangs past this aborts and logs as a timeout instead of blocking forever. `ollama` ships at 90000 since a hung local model is the main thing this is for.

Useful queries:

```bash
# Everything that hit a specific endpoint today
jq -r 'select(.endpoint=="ollama")' logs/$(date +%F).jsonl

# Warning-and-worse only (level >= 3), across retained days
jq -r 'select(.level >= 3)' logs/*.jsonl

# Slowest requests today
jq -s -r 'sort_by(-.durationMs) | .[:10][] | "\(.durationMs)ms \(.endpoint) \(.model)"' logs/$(date +%F).jsonl

# Requests per endpoint (rough volume/error-rate check)
jq -r '.endpoint' logs/*.jsonl | sort | uniq -c | sort -rn
```

### Cache status

`POST /cache-status` with `{"model": "<model or a => chain>"}` and an `x-session-id` header returns `{"model", "cache": "live"|"expired", "probe"}` for the first model in the chain that isn't circuit-open, so an agent can decide whether to keep growing its context or truncate and rebuild. State is per (session, endpoint + upstream model): an alias and the direct model name that land on the same provider model share it. A session that never sent that model reads `expired`; state is in memory, so a router restart resets it.

How "live" is decided is the `cacheProbe` setting, on a rule (wins) or an endpoint, default `ttl`:

- `ttl` — last successful send was within the `cacheTtlMs` (a rule's wins over the endpoint's; default 5 min). Right for hosted providers. Set it per rule when models behind one endpoint cache for different lengths: measured on Ollama cloud, Gemma 4 keeps its cache about 3 minutes while DeepSeek keeps it far longer.
- `ollama-ps` — for local Ollama, whose cache lives while the model stays loaded: live = this session sent the model **and** `GET /api/ps` still lists it with a future `expires_at` (its keep-alive unload time). No timer, so an idle hour doesn't invalidate it, while an eviction to load another model does. `:cloud` models aren't local and use `ttl`.
- `lmstudio-state` — the same using LM Studio's `/api/v0/models` `state: "loaded"`.

**Telling the router what you plan to send.** Add `"plan"` to the request body and the answer also says what to do about it:

```json
POST /cache-status   x-session-id: sess1
{"model": "role/conversational-agent", "plan": {"units": 150000}}

{"model": "role/conversational-agent", "cache": "live", "probe": "ttl", "ageMs": 42000, "ttlMs": 300000,
 "plan": {"units": 150000, "estTokens": 148500, "tokensPerUnit": 0.99, "ratioSource": "measured", "samples": 200,
          "cliffTokens": 100000, "cliffMargin": 0.9, "limitTokens": 90000, "advice": "cut", "reason": "over-cliff", "maxUnits": 90909}}
```

`plan` is exactly one of `{"units": N}` (the router's size measure, `ceil(bytes / 4)`), `{"bytes": N}`, or `{"body": {...}}` (the Anthropic-shaped request, measured by the same code that writes the context breakdown). The answer always keeps `cache` truthful (`live`/`expired`) and puts the decision beside it: `advice` is `ok` or `cut`; `reason` is `cold`, `over-cliff` or `cold-over-cliff`; `maxUnits` is the size to cut to; on `ok` with a cliff configured, `headroomUnits` is how much more could be sent. The router only says how much; the caller decides what to cut. `ageMs` (since this session last sent this model; `null` if never) and `ttlMs` are always in the answer.

How it decides: `estTokens` is the planned units times the **measured tokens per unit** for this provider and upstream model (the same figure as the `tokens/unit` column of `prefixrouter context`, from the last 200 requests in 7 days whose responses reported usage; with fewer than 5 samples it uses 1, and `ratioSource` says `default`). Per rule (wins) or endpoint:

- `priceCliffTokens` — the input size above which the provider reprices the whole request (Claude Haiku: 100000). Unset means no cliff.
- `cliffMargin` — the fraction of the cliff to stay under; default 0.9, because token counts are estimates.
- `coldCutUnits` — when the cache is cold, the largest request worth sending as is. For a model whose cached input is very cheap, the cold fill is the expensive part, so this is how small to make it. Unset means never cut because of coldness.

`cut` is advised when the estimate exceeds the cliff after the margin (warm or cold), or the cache is cold and the plan exceeds `coldCutUnits`; with both, `maxUnits` is the tighter limit. A plan that is not exactly one of the three forms is a 400.

A probe that can't reach its server or recognize the model answers "unknown" and the response falls back to `ttl` (the `probe` field says which one answered). Neither local server exposes real cache contents, so "loaded" is a proxy: another session could have overwritten your slot. Ollama unloads idle models after ~5 minutes unless `OLLAMA_KEEP_ALIVE` (or the request's `keep_alive`) says otherwise; raise it if you want caches to outlive idle periods.

### Request context breakdown (`context`)

Every delivery attempt records where its request bytes go -- `system`, `tools`, `user_text`, `assistant_text`, `thinking`, `tool_use`, `tool_result`, `image`/`document`, `other_blocks`, a `tag:<name>` bucket for each recognised XML section in user text (`briefing`, `recent-turns`, `context`, `message`, `task`, `webhook`, `system_response`, `system-reminder`; the list is `DEFAULT_TAGS` in `lib/breakdown.js`), and `structure` (JSON keys, quoting, everything left over) -- as a row in `usage.db`'s `request_context` table, with the `x-session-id`, the `x-agent-group` (also logged as `agentGroup` on every JSONL event and as an `agentGroup` column on `events`, so per-agent usage can be queried; blank when the caller doesn't send the header), the model string the caller asked for (`role/conversational-agent`), the provider (`endpoint`), the friendly model name (`simpleName`), the upstream model string and message count. Sizes are **units = ceil(bytes / 4)**: tokens aren't comparable across models, so this is one ballpark measure everywhere (each segment rounds up separately, so unit sums can exceed the total). Response token counts aren't copied: they are joined from `events` by `correlationId`.

```bash
prefixrouter context [--days 7] [--session ID] [--model NAME] [--requests N]   # --model matches requested, friendly, upstream or provider
```

Prints the segments ranked by size (units, share, average per request), a per-route calibration table (requested model -> provider -> friendly model -> upstream, with estimate units vs. the provider's real prompt tokens, so `tokens/unit` shows how far the ballpark is off for each model), and with `--requests N` the last N requests one per row. Breakdown failures never affect the request itself.

### Usage history and `stats`

`request-stats` and `retry_failure` events are also written to `logs/usage.db` (SQLite, kept indefinitely — the JSONL files are just the 5-day debug trail). `prefixrouter stats [--days 7] [--by day,simple,endpoint]` (default grouping: friendly model name + provider; `model` is also accepted; the raw upstream model string(s) appear in a trailing `upstreamModel` column for reference) prints a Markdown table: requests/ok/fail/retries, uncached vs cached input, output, cache share, average cached/uncached tokens per request, avg/p50/p95 latency, p95 time-to-first-token, cost.

**`simpleName`** (per rule, optional) — a short label recorded with every request through that rule, so the same model served by different providers can be compared like-for-like: give `fireworks/gpt-oss-120b` and `ollama/gpt-oss:120b-cloud` both `"simpleName": "gpt-oss-120b"`, then `stats --by day,simple`. Rules without one fall back to the upstream model name. `stats` also names rows recorded before a `simpleName` existed (and requests made by direct model string) by matching their upstream model against your rules' `rewriteModel`, so history stays under the same name. Set it on exact-match or role rules, not a `prefix/*` wildcard (that would lump every model under it together).

**Cost** is looked up from dated price records in `usage.db`, by each event's UTC day. Tables: `providers` (an endpoint name) and `models` (the friendly name) are joined by `provider_models`, which carry the provider's own model string (`gpt-oss:120b-cloud`); `prices` hang off a provider_model with `start_date`, `end_date` (both inclusive; `NULL` end = until further notice) and per-million-token `input`, `cache_read`, `cache_write`, `output` (`NULL` counts as 0). A new provider/model/join is created automatically the first time traffic shows up, so an unpriced model just costs the logged `costUsd` (Claude models only, otherwise 0) instead of failing. Manage prices with `prefixrouter prices` (list) and `prefixrouter price add --provider ollama --name gpt-oss:120b-cloud --from 2026-10-01 [--to 2026-12-31] [--model gpt-oss-120b] --input 0.15 --cache-read 0.014 --cache-write 0.15 --output 0.60`; `price add` ends an earlier open-ended record the day before `--from`, so a scheduled change is one command, and future dates just work. A record can carry a **peak window** with its own rates: add `--peak-input N --peak-cache-read N --peak-cache-write N --peak-output N --peak-days 1-5 --peak-hours 12-18` and any request whose logged UTC time falls on those ISO weekdays (Mon=1) and in those hours (start inclusive, end exclusive; either may be omitted for "any") is costed at the `peak-*` rates, everything else at the main rates (e.g. DeepSeek: off-peak 0.15 / 0.003 / 0.60, peak Mon–Fri 12:00–18:00 UTC 0.30 / 0.006 / 1.20, input / cached input / output). Time is the request's completion time, so a request straddling a boundary is costed by when it finished. If two records cover the same day, `stats` logs `price overlap: …` naming the price ids and uses the one with the latest start date; nothing is deleted, so fix it with SQL (`sqlite3 logs/usage.db`) afterwards. Older dbs are upgraded on the next `stats` run: events are linked to provider_models and, if `prices` is empty, seeded from the legacy `prices.json` as open-ended records from 1970-01-01 (that file is otherwise unused now). The retired per-row `price*` stamp columns on `events` are left in place as history.

**Flat-fee plans** (e.g. Ollama's $20/month for $60 of token credit): per-token prices only say how much *credit* a request used, not what you paid. Record the plan with `prefixrouter subscription add --provider ollama --from 2026-09-25 --fee 20 --credit 60` (`subscriptions` lists them; dated like prices, and a later open-ended plan ends the earlier one). `stats` then shows two columns: `creditUsd` (token-priced value, comparable across models) and `costUsd` (what you're billed). For per-token providers they're equal; for a plan provider each day's share of the fee (fee ÷ days in that month) is split across that day's requests in proportion to their credit, so its monthly `costUsd` is exactly the fee. Days with no requests at all are listed under the table as unused fee, not spread over busy days.

`prefixrouter burn [--days 14]` compares each day's credit with the daily budget (`credit ÷ 30`) and shows how many days the monthly credit would last at that day's rate (`creditLastsDays`; 30 = exactly on budget). A summary line gives the 7-day average, the streak of days in a row over budget, and the runway at the average rate. The provider is **OVER BUDGET** when credit over the last 7 complete days (today is partial, so excluded) exceeds their budget; `stats` prints a `WARNING` line in that case and `burn` exits 1, so it can drive a cron alert.

## Config layers (optional, shared + per-user files)

For a shared host, `config.json` can name extra files in `"layers"`, lowest priority first:

```json
{ "port": 8787, "layers": ["/etc/hive/prefixrouter/host.json", "/home/alice/prefixrouter-user.json"] }
```

- A layer may contain only `endpoints` and `rules`. Anything else (`port`, `host`, `auth`, `ledger`, `dumpLastBody`, `layers`) belongs to the main file; a layer that sets one is rejected.
- **Endpoints** merge by name, field by field: a user file can change one field (say `timeoutMs`) of a shared endpoint, or add its own.
- **Rules** are checked highest layer first, then the next, then the main file's own; first match wins. To override a shared alias, put a rule with the same `match` in the higher layer; it is used before the shared one is looked at.
- A literal `apiKey` is refused in any layer but the last (shared files are readable by others). Use `apiKeyEnv` or a credential proxy.
- A missing layer file counts as empty. A layer that fails to parse or validate is reported once on stderr and its last good content keeps being used (or it is skipped, if it was never good), so a bad edit cannot stop inference.
- Files are re-read on every request, so edits apply immediately; the in-memory cache state is unaffected.
- `prefixrouter config check` validates everything strictly (forbidden keys, dangling endpoint names, bad targets/shapes, literal keys) and exits 1 on errors; run it before installing a changed file. With layers, `add`, `remove` and `endpoint add|remove` edit only the last layer.

## Egress proxy support

Outbound `fetch()` calls honor `HTTPS_PROXY`/`NO_PROXY` via Node's native `--use-env-proxy` flag — no proxy-agent dependency. The bundled `./prefixrouter` script and `npm run serve` both default `HTTPS_PROXY` to `http://127.0.0.1:10255`, the OneCLI *gateway* (OneCLI's dashboard is on 10254; the proxy is not). Override the env var to point elsewhere, or unset it to fetch directly.

Using a credential-injecting proxy such as OneCLI, so provider keys never sit in this router's config:

- **Proxy credentials** go in the URL: `HTTPS_PROXY=http://x:<agent access token>@127.0.0.1:10255`. They are sent to the proxy as `Proxy-Authorization` (covered by a test).
- **Trust the proxy's CA.** Such a proxy intercepts TLS, so Node must trust its certificate authority: `NODE_EXTRA_CA_CERTS=/path/to/gateway-ca.pem` (OneCLI serves it at `/v1/gateway/ca` on its dashboard port).
- **Getting the token and CA: `prefixrouter onecli-setup`.** OneCLI's dashboard never shows an agent's token; programs fetch it with the project's personal API key (Overview page). `prefixrouter onecli-setup --url http://127.0.0.1:10254 --agent prefixrouter --proxy 127.0.0.1:10255 --env-out <file> --ca-out <file>` creates the agent if it is missing, fetches its config, and writes the env file (mode 0600, `HTTPS_PROXY` plus `NODE_EXTRA_CA_CERTS`) and the CA. The API key is read from the terminal (silently) or stdin, used for those two calls and never stored, because it can manage every agent and secret and the running router should not hold it. Re-run it after rotating a token.
- **Bypass it for local backends** (Ollama, LM Studio on localhost): `NO_PROXY=localhost,127.0.0.1`.
- **Keep the credential out of process arguments.** Put these variables in an environment file (mode 0600, for example a systemd `EnvironmentFile=`), never in a command line or a `docker run -e`, where `ps` shows them to every local user.

## Authentication (optional, per-deployment tokens)

Off by default, so existing setups are unchanged. For a host shared by several tenants, set `"auth": { "mode": "token" }` in `config.json`. Every request then needs a deployment token in the `x-prefixrouter-token` header, including `GET /`, `/status` and `/aliases`; without a valid one the router answers `401` before reading the body. A bad `auth` setting makes the router answer `500` rather than serve unauthenticated.

The token authenticates a *deployment* (its trusted gateway), not an agent: do not put it where agents can read it. The router takes `tenantId` and `deploymentId` from the token's record, never from caller headers, and writes them (with `authTokenId`) to the JSONL logs. Caller-supplied attribution such as `x-agent-group` is still logged as before but is only a claim. The token is not forwarded upstream.

```bash
prefixrouter token add --id depl-a1 --tenant tenant-a --deployment depl-a1 --out ./depl-a1.token
prefixrouter token list
prefixrouter token revoke --id depl-a1      # takes effect on the next request, no restart
```

`token add` writes the token to `--out` (mode 0600, refuses to overwrite) and never prints it; only its SHA-256 goes into `tokens.json` (mode 0600; path via `auth.tokensFile` or `PREFIXROUTER_TOKENS_FILE`). Tokens look like `prt1.<id>.<secret>`; the id is not secret. Tokens are not expired automatically, so rotate by adding a new token and revoking the old one.

A token is a shared secret: anyone who can read it can act as that deployment, and it travels in the clear unless the connection is protected. Keep the router on loopback or a private network, or put TLS in front of it. Mutual TLS is the planned stronger mode (see `docs/HIVE.md`).

## Inference ledger (optional, sealed segments)

Off by default. To keep an append-only, per-host record of inference usage for accounting, set `"ledger": { "dir": "/path", "hostId": "hive", "segmentMinutes": 60 }` in `config.json` (or `PREFIXROUTER_LEDGER_DIR` and `PREFIXROUTER_HOST_ID`). One router per ledger directory.

```
<dir>/active/20261114T1200Z.jsonl                            being written; do not replicate
<dir>/sealed/hosts/<hostId>/2026/11/14/1200.jsonl            immutable, complete
<dir>/sealed/hosts/<hostId>/2026/11/14/1200.manifest.json    sha256, byte and event counts
```

Each completed request, failed attempt and upstream error is one JSON line with a unique `eventId` (retries are separate events): host, verified tenant/deployment/token id (when token authentication is on), what the caller merely *claimed* (`claimed.agentGroup`, `claimed.sessionId`), model, provider, status, latency, token counts including cache classes, and an *estimated* cost. Never message content, replies or tokens.

When a segment's UTC period ends it is fsynced, hashed, made read-only and renamed into `sealed/` (manifest first, segment last, so a visible segment is complete). After a crash a partial last line is dropped and counted in the manifest. Replicate only `sealed/`; import by `eventId` to be idempotent. `prefixrouter ledger verify [--dir <dir>]` checks every sealed segment against its manifest.

For a single-tenant instance without token authentication, set `"ledger": { ..., "identity": { "tenantId": "user-a", "deploymentId": "depl-a" } }` and every event carries that identity (a verified token identity takes precedence).

Costs are estimates from the router's own prices, not invoices. A ledger write failure is logged to stderr and does not fail the request. Segment signatures (tamper evidence) are not implemented.

## Debugging: dumping the last request

By default nothing is dumped. To inspect the last outgoing OpenAI-shaped request body while debugging, set `PREFIXROUTER_DEBUG_LAST_REQUEST=<file>`. It is written with mode 0600 and overwritten on every request. It contains the full prompt, so use a private location and turn it off afterwards. (Older versions wrote it unconditionally to a fixed file under `/tmp`.)

## Testing

```bash
npm test
```

Plain `node:assert` script (`test.js`) — no test framework. Covers rule matching/priority, model-name rewriting, request/response translation, streaming (including fragmented tool-call arguments), and config load/save, using fake in-process upstreams where network calls would otherwise be needed.

## Launching an agentic CLI through the router

```bash
./with-router <command> [args...]   # generic: starts the router if needed, sets ANTHROPIC_BASE_URL, execs command
./claude-router [args...]           # convenience wrapper: with-router claude "$@"
```

Note: the client sends whatever model name it's configured to use, so this only routes traffic that matches a rule. Claude Code, for instance, sends its own model names (e.g. `claude-sonnet-5`) with no prefix — add a matching rule (or configure the tool's model setting to use a prefix you've mapped) before pointing it at the router.

## Roadmap

Shipped and removed from this list: content-capability `fallback`, `=>` model fallback chains, and connection-failure retry + circuit breaker (see above).

- **Chain onward on HTTP errors** — today only network failures and timeouts trip retry/breaker/chain; an upstream `5xx` or `429` is passed straight through to the caller. Treat `5xx`/`429` as retryable too (only before any response bytes have been written, so not mid-stream), and honour `Retry-After` on `429`. Leave other `4xx` alone — those are the caller's or the config's problem, and chaining onward would just hide it.
- **One price source** — `lib/usage.js` has a Claude-only price table that ignores cache read/write rates (cache reads are billed as full input), while the `prices` table has per-category rates for everything else. Add the Claude models to `prices`, price the logged `costUsd` from it, and drop the hardcoded table.
- **More per-request stats** (where the provider reports them) — reasoning tokens (currently hidden inside output tokens), output tokens/second, finish reason, and which chain link actually served a request (plus which were skipped).
- **Name and price every routed model** — `role/code-worker` (`deepseek-v4.1-flash:cloud`) has no `simpleName` and no `prices` record, so it shows under its raw name at $0.
- **Investigate and fix a proxy credential leaking via process arguments** (found 2026-09-30) — the `nanoclaw-agent` containers started by `lumen-nanoclaw` (`docker run … -e HTTPS_PROXY=http://x:<token>@host.docker.internal:10255`, plus the `HTTP_PROXY` and lowercase variants) put the OneCLI proxy credential on the `docker` command line, so any local process can read it from `ps` / `pgrep -fl` (it also appeared in this session's terminal output). To do: (1) confirm what the token grants and **rotate it**, since it should be treated as exposed; (2) find every launcher that does this, and check whether this repo's `prefixrouter` / `npm run serve` / `with-router` scripts put `HTTPS_PROXY` credentials in argv or the launchd plist; (3) stop passing it in argv: use `docker run --env-file` (mode 600) or `-e HTTPS_PROXY` with no value so docker inherits it, or have the gateway authenticate by source (no credential in the URL); (4) verify with `ps -ww` that no credential appears in any process arguments.
- **Modular re-router (pluggable routing factors)** — today a rule maps a request to one model (plus `=>` fallback chains and the breaker for failures). Add a re-router stage after the rule match: an ordered list of small modules, each `(ctx) => { model, reason } | null`, where `ctx` carries the matched rule, the requested model, session id, a clock, health/breaker state, cache state, recent usage (credit burn vs budget) and request features (size, tools). The first module that returns a decision wins; the result still goes through the fallback chain and breaker, and a module that throws is skipped (fail open to the unrerouted rule). Per-rule config, e.g. `"reroute": [{ "module": "schedule", "when": { "days": "1-5", "hours": "12-18", "tz": "UTC" }, "use": "gpt-oss:120b-cloud" }]`. **First use case:** `role/cheap-worker` on DeepSeek 4.1 Flash except during its peak window (Mon–Fri 12:00–18:00 UTC, all rates double), when it falls back to gpt-oss-120b. Later modules: budget burn (route to the cheaper model when daily credit passes `credit ÷ 30`, reusing `burn`'s numbers), cache warmth, health or error rate, request shape, provider concurrency. **Design constraints from the data:** (1) a model switch is a cold cache, and cached input is ~90% of tokens, so switching at the 12:00 and 18:00 UTC boundaries has a real cost — keep a session on its model until its cache goes idle (reuse `cacheState` / the cache probes) and add hysteresis, so a switch only happens when the saving beats the cold-start penalty; (2) log every decision (`reroutedFrom`, `reason`) and add a `stats` column so the effect is measurable; (3) inject the clock so the schedule logic is unit-testable at window boundaries; (4) pricing already follows the model actually used (time-aware price records), so credit costing needs no change. The modules above are the building blocks of the **strategy router** (next item).
- **Strategy router (model strings map to strategies)** (working title was "deterministic router") — today a model string such as `role/cheap-worker` resolves 1:1 to one provider and model. In the strategy router it resolves to a **strategy** that picks the concrete `(endpoint, model)` per request from explicit factors (time, expected cache state, workload), built from the re-router modules above. The current 1:1 mapping is simply the simplest strategy (`fixed`), so existing config keeps working unchanged, and clients keep sending the same model string and never see a switch. Strategy kinds: **`schedule`** — e.g. `role/cheap-worker` on gpt-oss-120b during DeepSeek's peak window (Mon–Fri 12:00–18:00 UTC, which is 07:00–13:00 America/Chicago while on CDT) and on DeepSeek 4.1 Flash otherwise; write windows in UTC or with an explicit `tz` so a local-time window is never mistaken for UTC. **`decision`** — a Jev-style decision model (a one-pass "typed decision" model that returns probabilities over a list of options in ~100 ms; see the vault's *Jev Model Family Research Report* and the existing decision to self-host one on the Mac Mini for the Dispatcher) classifies the request over the candidate models or tiers, and the strategy weighs that against the cache state of the last-used model: follow the classifier only when it is confident (the Dispatcher work's starting point is ≥0.7 probability and ≥0.25 margin), otherwise stay on the last-used model; and when it disagrees with the last-used model, switch only if the expected saving beats the cold-cache penalty, which the price records let us compute: staying costs about `context tokens × the last model's cached rate`, switching costs about `context tokens × the new model's uncached input rate`, plus the cache that is lost for later turns. **Determinism is a property of a strategy, not of the router:** `fixed` and `schedule` are pure functions of (model string, request features, clock, a snapshot of recorded state), with fixed tie-breaking, so the same inputs always give the same route; a `decision` strategy depends on the classifier, so it logs the classifier's probabilities and every factor it weighed with each routing decision, which is enough to explain, audit and replay a choice. Needs: (1) a `strategies` config section (named strategies with their kind, ordered windows/conditions and a default) that rules can point at, validated at load; (2) `prefixrouter route --explain <model> [--at <ISO time>] [--session <id>]`, printing the chosen route, the factors consulted and why, so a strategy can be checked without sending traffic (for `decision` strategies it shows the classifier's probabilities, or replays a recorded decision); (3) every routed request logs the strategy, the factors and the resolved target, with a `stats` column; (4) `/cache-status` resolves the strategy at the current time and, for `schedule` strategies, also reports when it next switches (`switchesAt`), so a caller can plan around the cache loss a switch causes; cache state is already keyed by endpoint + upstream model, so it follows the resolved target; (5) session stickiness and switch hysteresis (see the re-router item) are part of the strategy contract, not left to each module; (6) the classifier call sits in the request path, so it has a hard time limit and a defined fallback: on timeout or error the strategy keeps the last-used model, then the strategy's default; (7) **strategies receive the task, not just the model string**: a descriptor of the request (modalities present, estimated input tokens, requested max output, tools, session id) plus any flexibility the requester declares (a request header or body field, e.g. `truncate` = may drop older context by a stated policy, `split` = may send the image and the text as separate requests). Features are extracted lazily, so a purely hardcoded strategy (`fixed`, `schedule`) never pays for inspecting the content, and a `decision` strategy only does when it needs to. Before any factor logic a **compatibility gate** removes the candidates that cannot serve the task, from per-model capability metadata (accepted modalities, context window, max output): a vision request is never offered to a text-only model, and a 450k-token request is never offered to a 128k-context model. Today's check (`lib/capability.js`, the `mimeTypes` allowlist and the content-capability `fallback`) is per **endpoint** and covers mime types only, but one endpoint such as `ollama` serves both vision-capable and text-only models and context windows are not modelled at all, so the metadata moves to the model level and the existing checks are reused behind the gate. If no candidate is compatible the strategy returns a structured refusal that says why and what would make it work (e.g. `{ reason: "context", limit: 128000, estimated: 450000, options: ["truncate", "split"] }`) and the requester decides; the router truncates only when the requester declared `truncate` (using the policy it named) and never splits or rewrites content on its own, since splitting changes what the model sees. The same verdict is available without sending traffic, through `--explain` and an HTTP equivalent, so a requester can ask "would this fit?" before building the request. Token estimates are deliberately cautious (a safety margin over a chars-per-token guess, or the session's last reported usage), because a wrong estimate here becomes either a needless refusal or an upstream 4xx. **Chaining (open design, not decided):** a strategy's answer need not be a concrete model: it can name a **group** (itself just another strategy), so a first-stage decider, e.g. a Jev-style classifier choosing between research, code and chat, sends the task to a group of models that are good at that, and the group's own strategy (schedule, cost, cache state, compatibility) picks the member. Things to settle when designing it: a depth limit and cycle detection at config load; the compatibility gate applying at every stage, with a stage's refusal carrying up the chain with the options that stage found; session stickiness at the group level or the member level (probably both: stay in the group, and stay on the member while its cache is warm); `--explain` and the decision log showing the whole chain with each stage's factors; and whether a later stage may overrule an earlier stage's confident choice (probably not).
- **Prefix tracking (guessed cached prefix per provider-model)** (idea, feeds the strategy router) — `cacheState` today is one in-memory timestamp per (session, endpoint + upstream model) and is lost on restart, but provider caches are keyed on the **prompt prefix**, not the session: a prefix cached by one session's request is also a hit for another's. Record, in `usage.db`, what each provider-model pair has probably already seen: per (provider_model, prefix fingerprint) the cumulative tokens covered, first and last time seen, and the cached tokens actually reported on the last request. At routing time the router fingerprints the incoming request at message boundaries (rolling hashes over a canonical form, so the content itself is never stored), finds the longest matching recorded prefix for **each candidate**, and gives the strategy "the first 140k tokens were already seen by X, which prefix-caches aggressively and charges $0.003 per million for them" — so the cost comparison in the `decision` strategy becomes per candidate (`cached guess × that model's cached rate + the rest × its input rate`) instead of only the last-used model's. It also lets `/cache-status` answer per prefix instead of per session. **Calibrate the guess against reality:** every response reports `cacheReadInputTokens`, so store guess-versus-actual per provider-model and learn each one's cache lifetime, minimum granularity (DeepSeek on Ollama reports cached counts in multiples of 256 tokens) and hit rate, rather than trusting one `cacheTtlMs` per endpoint. Needs: a table for the prefix records plus a retention policy (expire past the learned lifetime, cap rows per provider-model); an incremental, cheap fingerprint (hashing a 140k-token prompt on every request must not add noticeable latency, so hash per message block and reuse the previous turn's hashes); scoping rules (some providers cache per account, some per key or per region); and a privacy note (hashes and token counts only, never prompt text).
- **Inference dashboard (local web app)** — everything we have been reading off `stats`, `burn` and ad-hoc `sqlite3` queries, in one page served by the router itself (e.g. `GET /dashboard`, alongside the existing `/status` and `/aliases`), bound to localhost only. Read-only to start. Views: usage by day, provider and model (requests, failures, uncached/cached/output tokens, cache share, credit vs billed cost); Ollama **burn against the daily budget** (`credit ÷ 30`) with the runway in days and the over-budget streak; a **peak versus off-peak** split for models with peak pricing, shading the 12:00–18:00 UTC window and showing the hour-by-hour pattern; latency (p50/p95 total and first-token) and failure or empty-request rates per model; the price records and subscriptions in force (including future-dated ones) and any price-overlap errors; the live routing table and circuit-breaker state (what `/aliases` and `/status` show today); and later the strategy router's decisions (`--explain` output, switches, and guessed-versus-actual cache from prefix tracking). Display times in UTC with a local-time toggle, since the peak window and billing days are UTC. **Keep it simple:** one static HTML page with inline SVG charts and no build step or framework, fed by JSON endpoints (`/api/stats`, `/api/burn`, `/api/prices`, ...). `lib/stats.js` currently returns Markdown, so first split it into data (rows and aggregates) and rendering, and have `stats`, `burn` and the dashboard share the data layer. Never show prompt text or credentials; it reads `usage.db`, which holds token counts only. Writes (add a price or subscription, flip a role's model) are a later, separate step that needs the same care as the config file, since flipping a route moves spend immediately.


## Project layout

```
cli.js            CLI entry point (serve/list/add/remove/endpoint)
with-router        Generic launcher: ensure router is running, set ANTHROPIC_BASE_URL, exec a command
claude-router      Convenience wrapper: with-router claude "$@"
server.js         HTTP server: routes, translates, forwards
lib/match.js      Rule matching, endpoint/shape resolution, model rewriting
lib/translate.js  Anthropic <-> OpenAI request/response/stream translation
lib/config.js     Load/save config.json, auto-provision from config.default.json
lib/breakdown.js  Request body -> size segments (system/tools/history/tagged sections), `prefixrouter context`
lib/log.js        JSONL request logging, day-rotated, 5-day retention (see Logging above)
config.default.json  Tracked template (ships with anthropic/openai/ollama/lmstudio)
config.json       Your local config (gitignored, may hold credentials)
logs/             Daily JSONL logs (gitignored)
```
