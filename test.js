import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findRule, upstreamModel, resolveEndpoint, resolveShape } from "./lib/match.js";
import { toOpenAIRequest, toAnthropicResponse, createStreamTranslator } from "./lib/translate.js";

const config = {
  endpoints: {
    anthropic: { target: "https://api.anthropic.com", shapes: ["anthropic"] },
    ollama: { target: "http://localhost:11434", shapes: ["anthropic", "openai"] },
    special: { target: "http://special", shapes: ["openai"] },
  },
  rules: [
    // more specific rule listed first: it must win even though "ollama/*" also matches
    { match: "ollama/special", endpoint: "special", stripPrefix: true },
    { match: "ollama/*", endpoint: "ollama", stripPrefix: true },
    { match: "anthropic/*", endpoint: "anthropic", stripPrefix: true },
  ],
};

// first matching rule (config order) wins, not longest-prefix
assert.strictEqual(resolveEndpoint(config, findRule(config.rules, "ollama/special")).target, "http://special");
assert.strictEqual(resolveEndpoint(config, findRule(config.rules, "ollama/kimi-k2.6:cloud")).target, "http://localhost:11434");
assert.strictEqual(resolveEndpoint(config, findRule(config.rules, "anthropic/sonnet")).target, "https://api.anthropic.com");
assert.strictEqual(findRule(config.rules, "nope/x"), null);

// order matters: if the broad rule came first, it would shadow the specific one
const shadowed = [config.rules[1], config.rules[0]]; // ollama/* before ollama/special
assert.strictEqual(resolveEndpoint(config, findRule(shadowed, "ollama/special")).target, "http://localhost:11434");

assert.strictEqual(upstreamModel(config.rules[1], "ollama/kimi-k2.6:cloud"), "kimi-k2.6:cloud");

// resolveShape: prefer anthropic (no conversion) when accepted, else openai, else null
assert.strictEqual(resolveShape({ shapes: ["anthropic"] }), "anthropic");
assert.strictEqual(resolveShape({ shapes: ["openai"] }), "openai");
assert.strictEqual(resolveShape({ shapes: ["anthropic", "openai"] }), "anthropic");
assert.strictEqual(resolveShape({ shapes: [] }), null);

// upstreamModel: the four prefix-handling modes
assert.strictEqual(upstreamModel({ match: "foo/*" }, "foo/bar"), "foo/bar"); // none
assert.strictEqual(upstreamModel({ match: "foo/*", stripPrefix: true }, "foo/bar"), "bar");
assert.strictEqual(upstreamModel({ match: "foo/*", replacePrefix: "baz/" }, "foo/bar"), "baz/bar");
assert.strictEqual(upstreamModel({ match: "foo/*", rewriteModel: "fixed" }, "foo/bar"), "fixed");

// request translation: text + tool_result round trip
const oaReq = toOpenAIRequest(
  {
    model: "x",
    system: "be helpful",
    messages: [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "t1", name: "get_time", input: { tz: "UTC" } }],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "12:00" }] },
    ],
    tools: [{ name: "get_time", description: "time", input_schema: { type: "object" } }],
  },
  "kimi-k2.6:cloud"
);
assert.strictEqual(oaReq.model, "kimi-k2.6:cloud");
assert.strictEqual(oaReq.messages[0].role, "system");
assert.strictEqual(oaReq.messages.find((m) => m.role === "tool").tool_call_id, "t1");
assert.strictEqual(oaReq.tools[0].function.name, "get_time");

// non-stream response translation
const anthResp = toAnthropicResponse(
  {
    id: "abc",
    choices: [{ message: { content: "hello", tool_calls: [] }, finish_reason: "stop" }],
    usage: { prompt_tokens: 3, completion_tokens: 1 },
  },
  "ollama/kimi-k2.6:cloud"
);
assert.strictEqual(anthResp.content[0].text, "hello");
assert.strictEqual(anthResp.stop_reason, "end_turn");
assert.strictEqual(anthResp.usage.input_tokens, 3);

// streaming translation: text then tool call
const t = createStreamTranslator("ollama/x", "msg_1");
const e1 = t.next({ choices: [{ delta: { content: "hi " } }] }).join("");
assert.ok(e1.includes("message_start"));
assert.ok(e1.includes("content_block_start"));
assert.ok(e1.includes("text_delta"));
const e2 = t
  .next({ choices: [{ delta: { tool_calls: [{ index: 0, id: "t1", function: { name: "f", arguments: "{}" } }] } }] })
  .join("");
assert.ok(e2.includes("tool_use"));
const e3 = t.next({ choices: [{ delta: {}, finish_reason: "stop" }] }).join("");
const e4 = t.finish().join("");
assert.ok(e4.includes("message_stop"));

// config.js: round trip load/save via PREFIXROUTER_CONFIG override
{
  const tmp = path.join(os.tmpdir(), `prefixrouter-test-${process.pid}.json`);
  process.env.PREFIXROUTER_CONFIG = tmp;
  const { loadConfig, saveConfig } = await import("./lib/config.js");
  saveConfig({ port: 1234, endpoints: {}, rules: [{ match: "a/*", endpoint: "x" }] });
  const loaded = loadConfig();
  assert.strictEqual(loaded.port, 1234);
  assert.strictEqual(loaded.rules[0].match, "a/*");
  fs.unlinkSync(tmp);

  // missing config.json is auto-provisioned from config.default.json
  const loadedFromDefault = loadConfig();
  assert.ok(loadedFromDefault.endpoints.anthropic);
  assert.ok(loadedFromDefault.endpoints.openai);
  fs.unlinkSync(tmp);
}

console.log("all tests passed");
