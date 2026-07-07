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

- **`endpoints`** — named upstreams: a `target` URL, which request `shapes` the upstream accepts natively (`"anthropic"`, `"openai"`, or both), and optional credentials (`apiKeyEnv` or `apiKey`).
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
config.default.json  Tracked template (ships with anthropic/openai/ollama)
config.json       Your local config (gitignored, may hold credentials)
```
