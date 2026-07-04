import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findRule, upstreamModel } from "./lib/match.js";
import { toOpenAIRequest, toAnthropicResponse, createStreamTranslator } from "./lib/translate.js";

const rules = [
  { match: "anthropic/*", target: "https://api.anthropic.com", format: "anthropic", stripPrefix: true },
  { match: "ollama/*", target: "http://localhost:11434", format: "openai", stripPrefix: true },
  { match: "ollama/special", target: "http://special", format: "openai", stripPrefix: true },
];

// most-specific match wins
assert.strictEqual(findRule(rules, "ollama/special").target, "http://special");
assert.strictEqual(findRule(rules, "ollama/kimi-k2.6:cloud").target, "http://localhost:11434");
assert.strictEqual(findRule(rules, "anthropic/sonnet").target, "https://api.anthropic.com");
assert.strictEqual(findRule(rules, "nope/x"), null);

assert.strictEqual(upstreamModel(rules[1], "ollama/kimi-k2.6:cloud"), "kimi-k2.6:cloud");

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
  saveConfig({ port: 1234, rules: [{ match: "a/*", target: "http://x", format: "openai" }] });
  const loaded = loadConfig();
  assert.strictEqual(loaded.port, 1234);
  assert.strictEqual(loaded.rules[0].match, "a/*");
  fs.unlinkSync(tmp);
}

console.log("all tests passed");
