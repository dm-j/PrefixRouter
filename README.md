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

First run auto-creates `config.json` (gitignored) from the tracked `config.default.json`, which ships with `anthropic/*`, `openai/*`, and `ollama/*` already configured. Then:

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

## CLI

```
prefixrouter serve [--port 8787]
prefixrouter list
prefixrouter endpoint add --name <name> --target <url> --shapes <anthropic|openai|anthropic,openai> [--api-key-env NAME] [--api-key KEY]
prefixrouter endpoint remove --name <name>
prefixrouter add --match <pattern> --endpoint <name> [--strip-prefix | --replace-prefix STR | --rewrite-model NAME]
prefixrouter remove --match <pattern>
```

New rules are appended (lowest priority); reorder by editing `config.json`'s `rules` array directly.

## Running it as an always-on service (macOS)

```bash
./install-service.sh     # installs + starts a launchd LaunchAgent, runs at login, restarts if killed/crashed
./uninstall-service.sh    # stops and removes it
```

Logs go to `prefixrouter.log` in the project directory. launchd does not inherit your shell environment, so `ANTHROPIC_API_KEY`/`OPENAI_API_KEY` etc. won't reach the service unless you either bake them into the LaunchAgent plist yourself or (recommended) put the actual keys directly in `config.json`'s `apiKey` field instead of `apiKeyEnv`.

## Logging

Every request writes one JSON line to `logs/YYYY-MM-DD.jsonl` (gitignored). One file per calendar day, 2 days retained — older files are deleted automatically on the next request after rollover. All timestamps are **UTC**, and the field name says so explicitly (`timestamp-utc`) so it's never ambiguous or mistakable for local time. No message content is ever logged, only routing metadata:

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

## Egress proxy support

Outbound `fetch()` calls honor `HTTPS_PROXY`/`NO_PROXY` via Node's native `--use-env-proxy` flag — no proxy-agent dependency. The bundled `./prefixrouter` script and `npm run serve` both set `HTTPS_PROXY` to a local auth-injecting proxy (e.g. OneCLI) by default; override the env var to point elsewhere, or unset it to fetch directly.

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

## Project layout

```
cli.js            CLI entry point (serve/list/add/remove/endpoint)
with-router        Generic launcher: ensure router is running, set ANTHROPIC_BASE_URL, exec a command
claude-router      Convenience wrapper: with-router claude "$@"
server.js         HTTP server: routes, translates, forwards
lib/match.js      Rule matching, endpoint/shape resolution, model rewriting
lib/translate.js  Anthropic <-> OpenAI request/response/stream translation
lib/config.js     Load/save config.json, auto-provision from config.default.json
lib/log.js        JSONL request logging, day-rotated, 2-day retention (see Logging above)
config.default.json  Tracked template (ships with anthropic/openai/ollama)
config.json       Your local config (gitignored, may hold credentials)
logs/             Daily JSONL logs (gitignored)
```
