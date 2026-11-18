import assert from "node:assert";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { findRule, upstreamModel, resolveRoute, resolveEndpoint, resolveShape, parseChain } from "./lib/match.js";
import { toOpenAIRequest, toAnthropicResponse, createStreamTranslator } from "./lib/translate.js";
import { isMimeSupported, extractContentMimeTypes, unsupportedMimeTypes } from "./lib/capability.js";
import { isAvailable, recordFailure, recordSuccess, resetHealth } from "./lib/health.js";
import { resolveBindHost } from "./lib/config.js";
import { spawn } from "node:child_process";
import net from "node:net";
import { addToken, revokeToken, listTokens, hashToken, TOKEN_HEADER } from "./lib/auth.js";
import { ledgerSettings, segmentStart, recordLedger, sealDue, recoverOnStartup, verifySealed, toLedgerEvent } from "./lib/ledger.js";

// keep test traffic out of the real logs/ + usage.db (LOG_DIR is read when lib/log.js loads;
// server.js, which pulls it in, is only imported dynamically below, after this line)
process.env.PREFIXROUTER_LOG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "prefixrouter-test-logs-"));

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

// resolveRoute: an alias (rewriteModel) can point at another alias, resolved
// recursively, and activeWindow gates which of two same-match rules fires
const roleRules = [
  { match: "role/writer", endpoint: "a", activeWindow: { days: [1, 2, 3, 4, 5], startUtc: 12, endUtc: 18 }, rewriteModel: "role/writer-peak" },
  { match: "role/writer", endpoint: "b", rewriteModel: "role/writer-offpeak" },
  { match: "role/writer-peak", endpoint: "fireworks", rewriteModel: "gpt-oss-120b" },
  { match: "role/writer-offpeak", endpoint: "ollama", rewriteModel: "deepseek-v4-flash:cloud" },
];
const peak = resolveRoute(roleRules, "role/writer", new Date("2026-09-17T13:00:00Z")); // Thursday, in window
assert.strictEqual(peak.rule.endpoint, "fireworks");
assert.strictEqual(peak.model, "gpt-oss-120b");
const offPeak = resolveRoute(roleRules, "role/writer", new Date("2026-09-17T20:00:00Z")); // Thursday, outside window
assert.strictEqual(offPeak.rule.endpoint, "ollama");
assert.strictEqual(offPeak.model, "deepseek-v4-flash:cloud");
const weekend = resolveRoute(roleRules, "role/writer", new Date("2026-09-19T13:00:00Z")); // Saturday
assert.strictEqual(weekend.rule.endpoint, "ollama");
// a misconfigured cycle terminates via maxHops instead of hanging
const cyclic = [
  { match: "role/a", endpoint: "x", rewriteModel: "role/b" },
  { match: "role/b", endpoint: "y", rewriteModel: "role/a" },
];
assert.doesNotThrow(() => resolveRoute(cyclic, "role/a"));

// parseChain: splits a rule's "chain" field on "=>", trims whitespace, null when absent
assert.deepStrictEqual(parseChain({ chain: "a/x=>b/y" }), ["a/x", "b/y"]);
assert.deepStrictEqual(parseChain({ chain: " a/x => b/y => c/z " }), ["a/x", "b/y", "c/z"]);
assert.strictEqual(parseChain({}), null);
assert.strictEqual(parseChain({ match: "a/*" }), null);

// health: circuit breaker opens once failures reach the threshold, and a
// single success fully closes it again (BREAKER_THRESHOLD default is 3).
resetHealth();
assert.strictEqual(isAvailable("m"), true, "unknown model starts available");
recordFailure("m");
recordFailure("m");
assert.strictEqual(isAvailable("m"), true, "still under the failure threshold");
recordFailure("m");
assert.strictEqual(isAvailable("m"), false, "breaker opens once the threshold is reached");
recordSuccess("m");
assert.strictEqual(isAvailable("m"), true, "a success fully closes the breaker");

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

// capability.js: mime allowlist matching
assert.strictEqual(isMimeSupported(undefined, "image/png"), true); // no allowlist -- everything supported
assert.strictEqual(isMimeSupported(["text/*"], "text/plain"), true);
assert.strictEqual(isMimeSupported(["text/*"], "image/png"), false);
assert.strictEqual(isMimeSupported(["image/png"], "image/png"), true);
assert.strictEqual(isMimeSupported(["image/png"], "image/jpeg"), false);

// capability.js: extracting mime types out of an Anthropic-shaped body
assert.deepStrictEqual([...extractContentMimeTypes({ messages: [{ role: "user", content: "hi" }] })], []);
assert.deepStrictEqual(
  [...extractContentMimeTypes({
    messages: [{ role: "user", content: [{ type: "image", source: { media_type: "image/png" } }] }],
  })],
  ["image/png"]
);
// nested one level into tool_result.content -- the shape a Read-on-an-image
// tool result takes.
assert.deepStrictEqual(
  [...extractContentMimeTypes({
    messages: [
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "image", source: { media_type: "image/jpeg" } }] }],
      },
    ],
  })],
  ["image/jpeg"]
);

// capability.js: unsupportedMimeTypes
assert.deepStrictEqual(unsupportedMimeTypes({ mimeTypes: ["text/*"] }, new Set(["text/plain", "image/png"])), ["image/png"]);
assert.deepStrictEqual(unsupportedMimeTypes({}, new Set(["image/png"])), []); // no allowlist declared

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

// request translation: an image inline in a plain user message becomes an
// OpenAI content-parts array (text + image_url), not dropped.
const imgReq = toOpenAIRequest(
  {
    model: "x",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "what is this?" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "abc123" } },
        ],
      },
    ],
  },
  "x"
);
const imgUserMsg = imgReq.messages.find((m) => m.role === "user");
assert.ok(Array.isArray(imgUserMsg.content));
assert.strictEqual(imgUserMsg.content.find((p) => p.type === "text").text, "what is this?");
assert.strictEqual(imgUserMsg.content.find((p) => p.type === "image_url").image_url.url, "data:image/png;base64,abc123");

// request translation: an image inside a tool_result (e.g. a Read-tool
// result on an image file) can't ride in the OpenAI `tool` role (string
// content only) -- must arrive as a synthetic user message right after,
// not be silently dropped as it was before.
const toolImgReq = toOpenAIRequest(
  {
    model: "x",
    messages: [
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: "xyz789" } }],
          },
        ],
      },
    ],
  },
  "x"
);
const toolMsg = toolImgReq.messages.find((m) => m.role === "tool");
assert.strictEqual(toolMsg.tool_call_id, "t1");
assert.strictEqual(typeof toolMsg.content, "string"); // tool role must stay string-only
const followUp = toolImgReq.messages[toolImgReq.messages.indexOf(toolMsg) + 1];
assert.strictEqual(followUp.role, "user");
assert.strictEqual(followUp.content[0].image_url.url, "data:image/jpeg;base64,xyz789");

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

// streaming translation: tool call arguments split across multiple chunks
// (same index, no name/id after the first chunk -- how OpenAI-compatible
// servers fragment long argument strings) must concatenate, not clobber.
const t2 = createStreamTranslator("ollama/x", "msg_2");
t2.next({ choices: [{ delta: { tool_calls: [{ index: 0, id: "t1", function: { name: "get_weather", arguments: "" } }] } }] });
const frag1 = t2.next({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] } }] }).join("");
const frag2 = t2.next({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"Paris"}' } }] } }] }).join("");
assert.strictEqual((frag1.match(/content_block_start/g) || []).length, 0); // block already opened on first chunk
assert.ok(frag1.includes('"partial_json":"{\\"city\\":"'));
assert.ok(frag2.includes('"partial_json":"\\"Paris\\"}"'));

// parallel tool calls that all arrive at index 0 with distinct ids (Ollama + MiniMax) must stay separate blocks
const t3 = createStreamTranslator("ollama/x", "msg_3");
const par = [
  t3.next({ choices: [{ delta: { tool_calls: [{ index: 0, id: "a", function: { name: "f", arguments: '{"x":1}' } }] } }] }),
  t3.next({ choices: [{ delta: { tool_calls: [{ index: 0, id: "b", function: { name: "g", arguments: '{"y":2}' } }] } }] }),
  t3.finish(),
].flat().join("");
assert.strictEqual((par.match(/"type":"tool_use"/g) || []).length, 2);
assert.strictEqual((par.match(/"type":"content_block_stop"/g) || []).length, 2);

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

// Config layers: a shared host file and a user file extend the primary config.
{
  const { loadConfig, checkConfig } = await import("./lib/config.js");
  const { execFileSync } = await import("node:child_process");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prefixrouter-layers-"));
  const primaryFile = path.join(dir, "platform.json");
  const hostFile = path.join(dir, "host.json");
  const userFile = path.join(dir, "user.json");
  const write = (f, o) => fs.writeFileSync(f, typeof o === "string" ? o : JSON.stringify(o));
  const quiet = console.error; // layer errors are reported to stderr; keep the test output clean
  process.env.PREFIXROUTER_CONFIG = primaryFile;
  write(primaryFile, { port: 9, layers: [hostFile, userFile], endpoints: {}, rules: [] });
  write(hostFile, {
    endpoints: { ollama: { target: "https://ollama.com", shapes: ["openai"], timeoutMs: 90000 }, openai: { target: "https://api.openai.com", shapes: ["openai"] } },
    rules: [
      { match: "role/cheap-worker", endpoint: "ollama", rewriteModel: "gemma4:cloud" },
      { match: "ollama/*", endpoint: "ollama", stripPrefix: true },
    ],
  });

  // a missing user file is fine and the host file applies
  let c = loadConfig();
  assert.strictEqual(c.port, 9);
  assert.strictEqual(resolveRoute(c.rules, "role/cheap-worker").model, "gemma4:cloud");

  // user rules are evaluated first; endpoints merge field by field
  write(userFile, {
    endpoints: { ollama: { timeoutMs: 5000 } },
    rules: [{ match: "role/cheap-worker", endpoint: "openai", rewriteModel: "gpt-x" }],
  });
  c = loadConfig();
  assert.strictEqual(resolveRoute(c.rules, "role/cheap-worker").model, "gpt-x", "user rule wins");
  assert.strictEqual(resolveRoute(c.rules, "ollama/llama3").model, "llama3", "host rule still applies where the user has none");
  assert.strictEqual(c.endpoints.ollama.timeoutMs, 5000, "user overrides one field");
  assert.strictEqual(c.endpoints.ollama.target, "https://ollama.com", "and keeps the rest of the host endpoint");

  // a layer cannot set platform keys; a layer that never validated is skipped
  const user2File = path.join(dir, "user2.json");
  write(primaryFile, { port: 9, layers: [hostFile, user2File], endpoints: {}, rules: [] });
  write(user2File, { port: 1, auth: { mode: "off" }, rules: [] });
  console.error = () => {};
  c = loadConfig();
  console.error = quiet;
  assert.strictEqual(c.port, 9, "layer cannot change the port");
  assert.strictEqual(c.auth, undefined, "layer cannot change auth");
  assert.strictEqual(resolveRoute(c.rules, "role/cheap-worker").model, "gemma4:cloud", "a layer that never validated is skipped");
  let r = checkConfig();
  assert.ok(r.errors.some((e) => e.includes('"port" is not allowed')), "check names the forbidden key");
  assert.ok(r.errors.some((e) => e.includes('"auth" is not allowed')));
  write(primaryFile, { port: 9, layers: [hostFile, userFile], endpoints: {}, rules: [] });

  // a good layer that later breaks keeps its last good content
  write(userFile, { rules: [{ match: "x/*", endpoint: "ollama" }] });
  loadConfig();
  write(userFile, "{ not json");
  console.error = () => {};
  c = loadConfig();
  console.error = quiet;
  assert.ok(c.rules.some((x) => x.match === "x/*"), "last good content used while the file is broken");
  assert.ok(checkConfig().errors.length > 0, "but check still reports the break");

  // literal keys are refused in a shared layer, allowed in the last (user) layer
  write(hostFile, { endpoints: { bad: { target: "https://x.example", shapes: ["openai"], apiKey: "sk-secret" } }, rules: [] });
  write(userFile, { endpoints: { mine: { target: "https://y.example", shapes: ["openai"], apiKey: "sk-mine" } }, rules: [] });
  r = checkConfig();
  assert.ok(r.errors.some((e) => e.includes("apiKey") && e.includes(hostFile)));
  assert.ok(!r.errors.some((e) => e.includes(userFile)), "the user layer may hold its own key");

  // check catches dangling endpoint references and bad targets/shapes
  write(hostFile, { endpoints: { e: { target: "not a url", shapes: ["soap"] } }, rules: [{ match: "a/*", endpoint: "missing" }] });
  write(userFile, { rules: [] });
  r = checkConfig();
  assert.ok(r.errors.some((e) => e.includes("not a valid URL")));
  assert.ok(r.errors.some((e) => e.includes("shapes")));
  assert.ok(r.errors.some((e) => e.includes('"missing" is not defined')));

  // a clean setup passes, via the CLI too (exit status)
  write(hostFile, { endpoints: { ollama: { target: "https://ollama.com", shapes: ["openai"] } }, rules: [{ match: "ollama/*", endpoint: "ollama", stripPrefix: true }] });
  write(userFile, { rules: [{ match: "dup", endpoint: "ollama" }, { match: "dup", endpoint: "ollama" }] });
  r = checkConfig();
  assert.deepStrictEqual(r.errors, []);
  assert.ok(r.warnings.some((w) => w.includes('"dup" appears twice')));
  const cli = (...args) => execFileSync(process.execPath, ["cli.js", ...args], { env: { ...process.env, PREFIXROUTER_CONFIG: primaryFile }, encoding: "utf8" });
  assert.ok(cli("config", "check").includes("OK:"));

  // editing commands change only the user layer, never the host file or platform file
  const hostBefore = fs.readFileSync(hostFile, "utf8");
  const primaryBefore = fs.readFileSync(primaryFile, "utf8");
  write(userFile, { rules: [] });
  cli("add", "--match", "mine/*", "--endpoint", "ollama", "--strip-prefix");
  assert.strictEqual(fs.readFileSync(hostFile, "utf8"), hostBefore);
  assert.strictEqual(fs.readFileSync(primaryFile, "utf8"), primaryBefore);
  assert.ok(JSON.parse(fs.readFileSync(userFile, "utf8")).rules.some((x) => x.match === "mine/*"));
  assert.throws(() => cli("add", "--match", "z/*", "--endpoint", "nope"), /No endpoint named/ , "unknown endpoint refused");

  // without layers nothing changes: the primary file is the whole config
  write(primaryFile, { port: 5, endpoints: { a: { target: "http://a.example", shapes: ["openai"] } }, rules: [{ match: "a/*", endpoint: "a" }] });
  assert.deepStrictEqual(loadConfig().rules, [{ match: "a/*", endpoint: "a" }]);

  delete process.env.PREFIXROUTER_CONFIG;
  fs.rmSync(dir, { recursive: true, force: true });
}

// server.js streaming self-check: proves both stream paths deliver chunks
// incrementally (not buffered) against fake upstreams, no live network needed.
{
  function fakeUpstream(path, frames) {
    return new Promise((resolve) => {
      const server = http.createServer((req, res) => {
        if (req.url !== path) {
          res.writeHead(404);
          return res.end();
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        let i = 0;
        const sendNext = () => {
          if (i >= frames.length) return res.end();
          res.write(frames[i++]);
          setTimeout(sendNext, 15); // spaced out so chunks can't coalesce into one TCP read
        };
        sendNext();
      });
      server.listen(0, () => resolve(server));
    });
  }

  function streamRequest(port, body) {
    return new Promise((resolve, reject) => {
      const req = http.request(
        { port, path: "/v1/messages", method: "POST", headers: { "content-type": "application/json" } },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c.toString("utf8")));
          res.on("end", () => resolve(chunks));
        }
      );
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
  }

  const anthropicUpstream = await fakeUpstream(
    "/v1/messages",
    [
      `event: message_start\ndata: {"type":"message_start"}\n\n`,
      `event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}\n\n`,
      `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
    ]
  );
  const openaiUpstream = await fakeUpstream("/v1/chat/completions", [
    `data: {"choices":[{"delta":{"content":"hi "}}]}\n\n`,
    `data: {"choices":[{"delta":{"content":"there"},"finish_reason":"stop"}]}\n\n`,
    `data: [DONE]\n\n`,
  ]);

  const tmp = path.join(os.tmpdir(), `prefixrouter-stream-test-${process.pid}.json`);
  process.env.PREFIXROUTER_CONFIG = tmp;
  const { saveConfig } = await import("./lib/config.js");
  saveConfig({
    port: 0,
    endpoints: {
      passthrough: { target: `http://localhost:${anthropicUpstream.address().port}`, shapes: ["anthropic"] },
      translated: { target: `http://localhost:${openaiUpstream.address().port}`, shapes: ["openai"] },
    },
    rules: [
      { match: "pass/*", endpoint: "passthrough", stripPrefix: true },
      { match: "trans/*", endpoint: "translated", stripPrefix: true },
    ],
  });

  const { startServer } = await import("./server.js");
  const routerServer = startServer(0);
  await new Promise((resolve) => routerServer.on("listening", resolve));
  const routerPort = routerServer.address().port;

  const passChunks = await streamRequest(routerPort, { model: "pass/x", stream: true, messages: [] });
  assert.ok(passChunks.length > 1, "anthropic-shape passthrough should arrive in multiple chunks, not buffered");
  assert.ok(passChunks.join("").includes("message_stop"));

  const transChunks = await streamRequest(routerPort, { model: "trans/x", stream: true, messages: [] });
  assert.ok(transChunks.length > 1, "openai-shape translated stream should arrive in multiple chunks, not buffered");
  const transJoined = transChunks.join("");
  assert.ok(transJoined.includes("content_block_delta"));
  assert.ok(transJoined.includes("message_stop"));

  routerServer.close();
  anthropicUpstream.close();
  openaiUpstream.close();
  fs.unlinkSync(tmp);
}

// capability + fallback routing, end to end: an endpoint that declares
// mimeTypes rejects unsupported content unless the rule has a fallback, in
// which case the request reroutes to the fallback's own endpoint entirely.
{
  function fakeJsonUpstream(receivedBodies) {
    return new Promise((resolve) => {
      const server = http.createServer((req, res) => {
        let chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          receivedBodies.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ id: "x", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], model: "x", stop_reason: "end_turn", usage: {} }));
        });
      });
      server.listen(0, () => resolve(server));
    });
  }

  function jsonRequest(port, body) {
    return new Promise((resolve, reject) => {
      const req = http.request(
        { port, path: "/v1/messages", method: "POST", headers: { "content-type": "application/json" } },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
        }
      );
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
  }

  const textOnlyReceived = [];
  const visionReceived = [];
  const textOnlyUpstream = await fakeJsonUpstream(textOnlyReceived);
  const visionUpstream = await fakeJsonUpstream(visionReceived);

  const imageBody = {
    model: "restricted/x",
    messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "abc" } }] }],
  };
  const textBody = { model: "restricted/x", messages: [{ role: "user", content: "hi" }] };

  const tmp = path.join(os.tmpdir(), `prefixrouter-capability-test-${process.pid}.json`);
  process.env.PREFIXROUTER_CONFIG = tmp;
  const { saveConfig } = await import("./lib/config.js");
  saveConfig({
    port: 0,
    endpoints: {
      textonly: { target: `http://localhost:${textOnlyUpstream.address().port}`, shapes: ["openai"], mimeTypes: ["text/*"] },
      vision: { target: `http://localhost:${visionUpstream.address().port}`, shapes: ["openai"] },
    },
    rules: [
      { match: "restricted/*", endpoint: "textonly", stripPrefix: true, fallback: "fallback/x" },
      { match: "fallback/*", endpoint: "vision", stripPrefix: true },
    ],
  });

  const { startServer } = await import("./server.js");
  const routerServer = startServer(0);
  await new Promise((resolve) => routerServer.on("listening", resolve));
  const routerPort = routerServer.address().port;

  await jsonRequest(routerPort, textBody);
  assert.strictEqual(textOnlyReceived.length, 1, "text-only content stays on the matched endpoint");
  assert.strictEqual(visionReceived.length, 0);

  await jsonRequest(routerPort, imageBody);
  assert.strictEqual(visionReceived.length, 1, "image content reroutes to the rule's fallback endpoint");
  assert.strictEqual(textOnlyReceived.length, 1, "the originally-matched endpoint never saw the image request");
  assert.strictEqual(visionReceived[0].body.model, "x", "fallback model string is stripPrefix'd same as any other rule");

  // No fallback configured: unsupported content fails loudly instead of
  // silently forwarding to an endpoint that can't handle it.
  const config2 = JSON.parse(fs.readFileSync(tmp, "utf8"));
  config2.rules[0].fallback = undefined;
  delete config2.rules[0].fallback;
  saveConfig(config2);
  const noFallbackResult = await jsonRequest(routerPort, imageBody);
  assert.strictEqual(noFallbackResult.status, 400);
  assert.ok(noFallbackResult.body.error.message.includes("doesn't support content type"));

  routerServer.close();
  textOnlyUpstream.close();
  visionUpstream.close();
  fs.unlinkSync(tmp);
}

// model fallback chains, end to end: an unreachable first link is skipped
// (after gentle retries) in favor of the next link in the same request.
{
  function fakeUpstream(received) {
    return new Promise((resolve) => {
      const server = http.createServer((req, res) => {
        let chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          received.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ id: "x", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], model: "x", stop_reason: "end_turn", usage: {} }));
        });
      });
      server.listen(0, () => resolve(server));
    });
  }

  function jsonRequest(port, body) {
    return new Promise((resolve, reject) => {
      const req = http.request(
        { port, path: "/v1/messages", method: "POST", headers: { "content-type": "application/json" } },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
        }
      );
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
  }

  // Nothing is listening on this port -- connecting to it refuses immediately.
  const dead = await fakeUpstream([]);
  const deadPort = dead.address().port;
  await new Promise((resolve) => dead.close(resolve));

  const upReceived = [];
  const up = await fakeUpstream(upReceived);

  const tmp = path.join(os.tmpdir(), `prefixrouter-chain-test-${process.pid}.json`);
  process.env.PREFIXROUTER_CONFIG = tmp;
  const { saveConfig } = await import("./lib/config.js");
  saveConfig({
    port: 0,
    endpoints: {
      down: { target: `http://127.0.0.1:${deadPort}`, shapes: ["anthropic"] },
      up: { target: `http://localhost:${up.address().port}`, shapes: ["anthropic"] },
    },
    rules: [
      { match: "down/*", endpoint: "down", stripPrefix: true },
      { match: "up/*", endpoint: "up", stripPrefix: true },
      { match: "chain/x", endpoint: "up", chain: "down/x => up/x" },
    ],
  });

  const { startServer } = await import("./server.js");
  const routerServer = startServer(0);
  await new Promise((resolve) => routerServer.on("listening", resolve));
  const routerPort = routerServer.address().port;

  const result = await jsonRequest(routerPort, { model: "chain/x", messages: [{ role: "user", content: "hi" }] });
  assert.strictEqual(result.status, 200, "falls through to the next chain link when the first is unreachable");
  assert.strictEqual(upReceived.length, 1, "the reachable link received the request");
  assert.strictEqual(upReceived[0].model, "x", "chain link went through its own rule's stripPrefix, same as any other rule");

  routerServer.close();
  up.close();
  fs.unlinkSync(tmp);
}

// lib/cacheState.js: no record reads as expired (not a distinct "none"
// state), a fresh record is live, and it goes expired again past the TTL.
{
  const { recordSend, status, resetCacheState } = await import("./lib/cacheState.js");
  resetCacheState();
  assert.strictEqual(status("s1", "anthropic/sonnet", 1000), "expired", "no record ever sent reads as expired");
  recordSend("s1", "anthropic/sonnet");
  assert.strictEqual(status("s1", "anthropic/sonnet", 1000), "live");
  assert.strictEqual(status("s1", "anthropic/haiku", 1000), "expired", "cache is per-model, switching models is a miss");
  assert.strictEqual(status("s1", "anthropic/sonnet", -1), "expired", "past the TTL reads as expired");
  resetCacheState();
}

// /cache-status, end to end: reports live/expired for the first ready model
// in a fallback chain, keyed per (session, model), and 503s when nothing in
// the chain is reachable.
{
  function jsonRequest(port, requestPath, body, headers = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request(
        { port, path: requestPath, method: "POST", headers: { "content-type": "application/json", ...headers } },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
        }
      );
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
  }

  function fakeUpstream() {
    return new Promise((resolve) => {
      const server = http.createServer((req, res) => {
        let chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ id: "x", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], model: "x", stop_reason: "end_turn", usage: {} }));
        });
      });
      server.listen(0, () => resolve(server));
    });
  }

  const up = await fakeUpstream();

  const tmp = path.join(os.tmpdir(), `prefixrouter-cachestatus-test-${process.pid}.json`);
  process.env.PREFIXROUTER_CONFIG = tmp;
  const { saveConfig } = await import("./lib/config.js");
  saveConfig({
    port: 0,
    endpoints: {
      up: { target: `http://localhost:${up.address().port}`, shapes: ["anthropic"], cacheTtlMs: 60_000 },
    },
    rules: [{ match: "up/*", endpoint: "up", stripPrefix: true }],
  });

  const { startServer } = await import("./server.js");
  const routerServer = startServer(0);
  await new Promise((resolve) => routerServer.on("listening", resolve));
  const routerPort = routerServer.address().port;

  const headers = { "x-session-id": "sess1" };
  const before = await jsonRequest(routerPort, "/cache-status", { model: "up/x" }, headers);
  assert.strictEqual(before.status, 200);
  assert.strictEqual(before.body.cache, "expired", "never sent under this session/model -> expired");

  await jsonRequest(routerPort, "/v1/messages", { model: "up/x", messages: [{ role: "user", content: "hi" }] }, headers);

  const after = await jsonRequest(routerPort, "/cache-status", { model: "up/x" }, headers);
  assert.strictEqual(after.body.cache, "live", "a successful send under this session/model is now live");

  const otherSession = await jsonRequest(routerPort, "/cache-status", { model: "up/x" }, { "x-session-id": "sess2" });
  assert.strictEqual(otherSession.body.cache, "expired", "cache state doesn't leak across sessions");

  // Claude Code posts /v1/messages?beta=true: not the exact route, so it takes the generic path -- which must
  // still record the cache send and the context breakdown, or /cache-status reads "expired" for real traffic.
  const beta = { "x-session-id": "sess-beta" };
  await jsonRequest(routerPort, "/v1/messages?beta=true", { model: "up/x", system: "s", messages: [{ role: "user", content: "hi" }] }, beta);
  assert.strictEqual((await jsonRequest(routerPort, "/cache-status", { model: "up/x" }, beta)).body.cache, "live", "?beta=true send is recorded");
  const { contextRows } = await import("./lib/db.js");
  const ctx = contextRows("2000-01-01", { session: "sess-beta" });
  assert.strictEqual(ctx.length, 1, "?beta=true request gets a context breakdown row");
  assert.strictEqual(ctx[0].requestedModel, "up/x");
  assert.strictEqual(ctx[0].endpoint, "up");

  const noModel = await jsonRequest(routerPort, "/cache-status", { model: "nope/x" }, headers);
  assert.strictEqual(noModel.status, 503, "no available model in the chain is a distinct failure, not a silent expired");

  routerServer.close();
  up.close();
  fs.unlinkSync(tmp);
}

// /cache-status with a plan: the caller describes the request it intends to send and the router answers ok or cut,
// from the cache state, the price cliff, the cold-cut size and the measured tokens per unit.
{
  const { adviseFromPlan, planUnits } = await import("./lib/cachePlan.js");
  const base = { cache: "live", calibration: null };
  assert.deepStrictEqual(adviseFromPlan({ ...base, units: 100 }), { units: 100, estTokens: 100, tokensPerUnit: 1, ratioSource: "default", samples: 0, cliffTokens: null, cliffMargin: null, limitTokens: null, advice: "ok", reason: null }, "no cliff, no cold cut: always ok, no headroom claimed");
  const cliff = { cliffTokens: 1000, coldCutUnits: 400 };
  assert.strictEqual(adviseFromPlan({ ...base, ...cliff, units: 500 }).advice, "ok", "warm and under the cliff");
  assert.strictEqual(adviseFromPlan({ ...base, ...cliff, units: 500 }).headroomUnits, 400, "headroom up to the margin (900)");
  const warmOver = adviseFromPlan({ ...base, ...cliff, units: 950 });
  assert.deepStrictEqual([warmOver.advice, warmOver.reason, warmOver.maxUnits], ["cut", "over-cliff", 900], "warm but over the cliff: cut to the margin");
  const coldMid = adviseFromPlan({ ...base, cache: "expired", ...cliff, units: 500 });
  assert.deepStrictEqual([coldMid.advice, coldMid.reason, coldMid.maxUnits], ["cut", "cold", 400], "cold and above coldCutUnits: cut to it");
  const coldOver = adviseFromPlan({ ...base, cache: "expired", ...cliff, units: 950 });
  assert.deepStrictEqual([coldOver.advice, coldOver.reason, coldOver.maxUnits], ["cut", "cold-over-cliff", 400], "cold and over the cliff: the tighter limit");
  assert.strictEqual(adviseFromPlan({ ...base, cache: "expired", cliffTokens: 1000, units: 500 }).advice, "ok", "cold is no reason to cut when coldCutUnits is unset");
  assert.strictEqual(adviseFromPlan({ ...base, cliffTokens: 1000, cliffMargin: 0.5, units: 600 }).advice, "cut", "cliffMargin applies");
  const m = adviseFromPlan({ cache: "live", units: 460, cliffTokens: 1000, calibration: { ratio: 2, samples: 10 } });
  assert.deepStrictEqual([m.ratioSource, m.estTokens, m.advice, m.maxUnits], ["measured", 920, "cut", 450], "measured tokens per unit scale the estimate and the limit");
  assert.strictEqual(adviseFromPlan({ cache: "live", units: 400, cliffTokens: 1000, calibration: { ratio: 2, samples: 2 } }).ratioSource, "default", "too few samples: the default is used, not a noisy ratio");
  assert.strictEqual(planUnits({ bytes: 4001 }), 1001);
  assert.strictEqual(planUnits({ body: { messages: [{ role: "user", content: "x".repeat(4000) }] } }) >= 1000, true);
  for (const bad of [null, "x", [], {}, { units: -1 }, { units: "5" }, { units: 1, bytes: 1 }, { body: [] }]) assert.throws(() => planUnits(bad), undefined, JSON.stringify(bad));

  const { configProblems } = await import("./lib/config.js");
  assert.deepStrictEqual(configProblems({ endpoints: { a: { priceCliffTokens: 100000, cliffMargin: 0.9, coldCutUnits: 4000 } } }), []);
  assert.strictEqual(configProblems({ endpoints: { a: { priceCliffTokens: -1 } } }).length, 1);
  assert.strictEqual(configProblems({ endpoints: { a: { cliffMargin: 1.5 } } }).length, 1);
  assert.strictEqual(configProblems({ rules: [{ match: "a", endpoint: "b", coldCutUnits: "lots" }] }).length, 1);

  function post(port, requestPath, body, headers = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request({ port, path: requestPath, method: "POST", headers: { "content-type": "application/json", ...headers } }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
      });
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
  }
  const upstream = http.createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "x", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], model: "x", stop_reason: "end_turn", usage: { input_tokens: 150, cache_read_input_tokens: 50, cache_creation_input_tokens: 0, output_tokens: 3 } }));
    });
  });
  await new Promise((resolve) => upstream.listen(0, resolve));
  const tmpPlan = path.join(os.tmpdir(), `prefixrouter-cacheplan-test-${process.pid}.json`);
  process.env.PREFIXROUTER_CONFIG = tmpPlan;
  const { saveConfig } = await import("./lib/config.js");
  saveConfig({
    port: 0,
    endpoints: { up: { target: `http://localhost:${upstream.address().port}`, shapes: ["anthropic"], cacheTtlMs: 60_000, priceCliffTokens: 1000, cliffMargin: 0.9, coldCutUnits: 400 } },
    rules: [{ match: "up/*", endpoint: "up", stripPrefix: true }],
  });
  const { startServer } = await import("./server.js");
  const srv = startServer(0);
  await new Promise((resolve) => srv.on("listening", resolve));
  const port = srv.address().port;
  const h = { "x-session-id": "plan1" };
  const ask = (plan, headers = h) => post(port, "/cache-status", { model: "up/x", ...(plan ? { plan } : {}) }, headers);

  const cold = await ask({ units: 100 });
  assert.deepStrictEqual([cold.body.cache, cold.body.ageMs, cold.body.ttlMs], ["expired", null, 60_000], "ageMs is null before any send; ttlMs is reported");
  assert.deepStrictEqual([cold.body.plan.advice, cold.body.plan.ratioSource, cold.body.plan.estTokens], ["ok", "default", 100]);
  const coldCut = (await ask({ units: 500 })).body;
  assert.deepStrictEqual([coldCut.cache, coldCut.plan.advice, coldCut.plan.reason, coldCut.plan.maxUnits], ["expired", "cut", "cold", 400]);
  assert.strictEqual((await ask(undefined)).body.plan, undefined, "no plan asked, none answered");

  await post(port, "/v1/messages", { model: "up/x", messages: [{ role: "user", content: "hi" }] }, h);
  const warm = (await ask({ units: 500 })).body;
  assert.deepStrictEqual([warm.cache, warm.plan.advice, warm.plan.headroomUnits], ["live", "ok", 400]);
  assert.strictEqual(typeof warm.ageMs, "number");
  const warmCut = (await ask({ units: 950 })).body;
  assert.deepStrictEqual([warmCut.cache, warmCut.plan.advice, warmCut.plan.reason, warmCut.plan.maxUnits], ["live", "cut", "over-cliff", 900], "warm but over the cliff stays 'live' and says cut");
  assert.strictEqual((await ask({ bytes: 4000 })).body.plan.units, 1000);
  assert.strictEqual((await ask({ body: { messages: [{ role: "user", content: "y".repeat(4000) }] } })).body.plan.advice, "cut", "a body over the cliff is measured and cut");
  for (const bad of [{ units: -1 }, { units: 1, bytes: 1 }, "x", {}]) assert.strictEqual((await ask(bad)).status, 400, `bad plan ${JSON.stringify(bad)} is a 400`);

  // calibration: five more requests with usage; the router now measures tokens per unit for this route
  for (let i = 0; i < 5; i++) await post(port, "/v1/messages", { model: "up/x", messages: [{ role: "user", content: "hello there ".repeat(10 + i) }] }, h);
  const { tokensPerUnit } = await import("./lib/db.js");
  let cal;
  for (let i = 0; i < 40 && !(cal = tokensPerUnit("up", "x")).samples >= 5; i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(cal.samples >= 5 && cal.ratio > 0, `calibration has samples (${JSON.stringify(cal)})`);
  const measured = (await ask({ units: 100 })).body.plan;
  assert.strictEqual(measured.ratioSource, "measured");
  assert.ok(Math.abs(measured.tokensPerUnit - cal.ratio) < 0.001, "the router reports the ratio it measured");
  assert.strictEqual(measured.estTokens, Math.ceil(100 * measured.tokensPerUnit));

  srv.close();
  upstream.close();
  fs.unlinkSync(tmpPlan);
}

// cache probes: ollama-ps / lmstudio-state against fake local servers, fallback to ttl when a
// probe can't tell, and selection + key wiring through /cache-status
{
  const { checkCache } = await import("./lib/cacheProbes.js");
  const { resetCacheState } = await import("./lib/cacheState.js");

  let loaded = []; // what the fake /api/ps and /api/v0/models report
  const local = await new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === "/api/ps") return res.end(JSON.stringify({ models: loaded.map((m) => ({ name: m.id, model: m.id, expires_at: m.expires_at })) }));
      if (req.url === "/api/v0/models") return res.end(JSON.stringify({ data: [{ id: "lm-model", state: loaded.length ? "loaded" : "not-loaded" }] }));
      // anything else: a tiny anthropic-shaped reply, so the router can "send" to this endpoint
      req.resume();
      req.on("end", () => res.end(JSON.stringify({ id: "x", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], model: "x", stop_reason: "end_turn", usage: {} })));
    });
    s.listen(0, () => resolve(s));
  });
  const endpoint = { target: `http://localhost:${local.address().port}` };
  const now = Date.now();
  const soon = new Date(now + 60_000).toISOString(), past = new Date(now - 60_000).toISOString();
  const ask = (probe, upModel, lastSent, ttlMs = 1000) => checkCache({ probe, endpoint, upModel, lastSent, ttlMs });

  // ollama-ps: loaded + unexpired = live; unloaded (idle out / evicted) = expired, no matter how recent our send
  loaded = [{ id: "gemma:e4b", expires_at: soon }];
  assert.deepStrictEqual(await ask("ollama-ps", "gemma:e4b", now - 3_600_000), { probe: "ollama-ps", cache: "live" }, "no TTL: an hour-old send is still live while loaded");
  assert.strictEqual((await ask("ollama-ps", "gemma:e4b", undefined)).cache, "expired", "never sent = nothing cached");
  assert.strictEqual((await ask("ollama-ps", "other:1b", now)).cache, "expired", "model not loaded = expired even if just sent");
  loaded = [{ id: "gemma:e4b:latest", expires_at: past }];
  assert.strictEqual((await ask("ollama-ps", "gemma:e4b", now)).cache, "expired", "past expires_at = about to unload");
  loaded = [{ id: "gemma:e4b:latest", expires_at: soon }];
  assert.strictEqual((await ask("ollama-ps", "gemma:e4b", now)).cache, "live", ":latest matches the bare name");
  // can't tell -> ttl answers, and says so
  assert.deepStrictEqual(await ask("ollama-ps", "glm:cloud", now), { probe: "ttl", cache: "live" }, ":cloud models aren't local: ttl decides");
  assert.deepStrictEqual(await checkCache({ probe: "ollama-ps", endpoint: { target: "http://127.0.0.1:1" }, upModel: "gemma:e4b", lastSent: now - 5000, ttlMs: 1000 }), { probe: "ttl", cache: "expired" }, "unreachable server falls back to ttl");
  assert.strictEqual((await ask("no-such-probe", "x", now)).probe, "ttl", "unknown probe name falls back to ttl");

  // lmstudio-state
  loaded = [{ id: "lm-model" }];
  assert.strictEqual((await ask("lmstudio-state", "lm-model", now)).cache, "live");
  loaded = [];
  assert.strictEqual((await ask("lmstudio-state", "lm-model", now)).cache, "expired", "not-loaded = expired");
  assert.deepStrictEqual(await ask("lmstudio-state", "unknown-id", now), { probe: "ttl", cache: "live" }, "id not in the list: don't guess, ttl decides");

  // through the router: probe chosen per endpoint and per rule; state keyed by where the request lands
  const tmp = path.join(os.tmpdir(), `prefixrouter-probe-test-${process.pid}.json`);
  process.env.PREFIXROUTER_CONFIG = tmp;
  const { saveConfig } = await import("./lib/config.js");
  saveConfig({
    port: 0,
    endpoints: { loc: { target: endpoint.target, shapes: ["anthropic"], cacheTtlMs: 1, cacheProbe: "ollama-ps" } },
    rules: [
      { match: "loc/*", endpoint: "loc", stripPrefix: true },
      { match: "alias/gemma", endpoint: "loc", rewriteModel: "gemma:e4b" },
      { match: "ttlonly/*", endpoint: "loc", stripPrefix: true, cacheProbe: "ttl" },
      { match: "longttl/*", endpoint: "loc", stripPrefix: true, cacheProbe: "ttl", cacheTtlMs: 60000 },
    ],
  });
  const { startServer } = await import("./server.js");
  const routerServer = startServer(0);
  await new Promise((resolve) => routerServer.on("listening", resolve));
  const port = routerServer.address().port;
  const post = (p, body, headers) => new Promise((resolve, reject) => {
    const r = http.request({ port, path: p, method: "POST", headers: { "content-type": "application/json", ...headers } }, (res) => {
      const c = []; res.on("data", (d) => c.push(d)); res.on("end", () => resolve(JSON.parse(Buffer.concat(c).toString())));
    });
    r.on("error", reject); r.end(JSON.stringify(body));
  });
  const h = { "x-session-id": "probe-sess" };
  loaded = [{ id: "gemma:e4b", expires_at: soon }];
  await post("/v1/messages", { model: "loc/gemma:e4b", messages: [{ role: "user", content: "hi" }] }, h); // send by the direct name
  await new Promise((r) => setTimeout(r, 20)); // past the endpoint's 1ms ttl: only the probe can say live
  {
    const a = await post("/cache-status", { model: "alias/gemma" }, h);
    assert.deepStrictEqual({ model: a.model, cache: a.cache, probe: a.probe }, { model: "alias/gemma", cache: "live", probe: "ollama-ps" }, "alias and direct name share cache state, and the endpoint's probe ignores the ttl");
  }
  assert.strictEqual((await post("/cache-status", { model: "ttlonly/gemma:e4b" }, h)).probe, "ttl", "a rule's cacheProbe overrides the endpoint's");
  await post("/v1/messages", { model: "longttl/gemma:e4b", messages: [{ role: "user", content: "hi" }] }, h);
  await new Promise((r) => setTimeout(r, 20)); // past the endpoint's 1ms ttl, inside the rule's 60s one
  assert.strictEqual((await post("/cache-status", { model: "longttl/gemma:e4b" }, h)).cache, "live", "a rule's cacheTtlMs overrides the endpoint's");
  assert.strictEqual((await post("/cache-status", { model: "ttlonly/gemma:e4b" }, h)).cache, "expired", "without a rule ttl the endpoint's applies");
  loaded = []; // workload swap evicts the model
  assert.strictEqual((await post("/cache-status", { model: "alias/gemma" }, h)).cache, "expired", "unloading flips live to expired");

  routerServer.close();
  local.close();
  fs.unlinkSync(tmp);
  resetCacheState();
}

// dated prices: provider_model join, open-ended / future / overlapping records, NULL -> 0

// x-agent-group lands on both usage.db tables (events + request_context)
{
  const { recordEvent, recordContext } = await import("./lib/db.js");
  const { DatabaseSync } = await import("node:sqlite");
  recordEvent({ "timestamp-utc": "2026-01-01T00:00:00.000Z", logtype: "request-stats", correlationId: "ag1", endpoint: "x", upstreamModel: "m", agentGroup: "dispatcher", tokens: { inputTokens: 1 } });
  recordContext({ ts: "2026-01-01T00:00:00.000Z", correlationId: "ag1", agentGroup: "dispatcher", endpoint: "x", model: "m", messageCount: 1, totalBytes: 1, totalUnits: 1, segments: {} });
  const d = new DatabaseSync(path.join(process.env.PREFIXROUTER_LOG_DIR, "usage.db"));
  assert.strictEqual(d.prepare("SELECT agentGroup g FROM events WHERE correlationId='ag1'").get().g, "dispatcher");
  assert.strictEqual(d.prepare("SELECT agentGroup g FROM request_context WHERE correlationId='ag1'").get().g, "dispatcher");
  d.close();
}

{
  const { recordEvent, addPrice, priceLookup } = await import("./lib/db.js");
  const ev = (day, endpoint, model, simpleName) => recordEvent({ "timestamp-utc": `${day}T00:00:00.000Z`, logtype: "request-stats", correlationId: day + model, endpoint, upstreamModel: model, simpleName, tokens: { inputTokens: 1 } });
  ev("2030-01-01", "prov", "up-model", "Friendly"); // unseen model auto-creates provider/model/join, no price yet
  const pm = addPrice({ provider: "prov", name: "up-model", from: "2030-01-01", input: 1, output: 2 }).providerModelId; // cache columns left NULL
  const price = () => priceLookup()(pm, "2030-01-01");
  assert.deepStrictEqual(price(), { in: 1, cr: 0, cw: 0, out: 2 }, "NULL price columns coalesce to 0");
  assert.strictEqual(priceLookup()(pm, "2029-12-31"), null, "before the first record: unpriced");

  // a later open-ended change ends the earlier open-ended record the day before
  assert.strictEqual(addPrice({ provider: "prov", name: "up-model", from: "2030-02-01", input: 5, output: 6 }).closedOpenEnded, 1);
  const at = priceLookup();
  assert.strictEqual(at(pm, "2030-01-31").in, 1, "old price through the day before the change");
  assert.strictEqual(at(pm, "2030-02-01").in, 5, "new price from its start date");
  assert.strictEqual(at(pm, "2099-01-01").in, 5, "NULL end date = until further notice");

  // overlap: logged, both records kept, latest start wins
  addPrice({ provider: "prov", name: "up-model", from: "2030-01-15", to: "2030-01-20", input: 9 });
  const errs = [];
  const origError = console.error;
  console.error = (m) => errs.push(m);
  const overlapped = priceLookup();
  const p = overlapped(pm, "2030-01-16");
  overlapped(pm, "2030-01-16");
  console.error = origError;
  assert.strictEqual(p.in, 9, "latest-start record wins an overlap");
  assert.strictEqual(errs.length, 1, "overlap is logged once per provider_model+day");
  assert.match(errs[0], /price overlap/);
  assert.strictEqual(priceLookup()(pm, "2030-01-10").in, 1, "the overlapped record is still there, untouched");
}

// flat-fee plan: fee split across each day by credit, idle days reported, burn vs monthly credit / 30
{
  const { recordEvent, addPrice, addSubscription, subscriptionLookup } = await import("./lib/db.js");
  const { statsTable, burnReport } = await import("./lib/stats.js");
  const cfg = path.join(process.env.PREFIXROUTER_LOG_DIR, "config.json");
  fs.writeFileSync(cfg, JSON.stringify({ rules: [] }));
  process.env.PREFIXROUTER_CONFIG = cfg;

  const iso = (ago) => new Date(Date.now() - ago * 864e5).toISOString().slice(0, 10);
  const dim = (day) => { const [y, m] = day.split("-").map(Number); return new Date(Date.UTC(y, m, 0)).getUTCDate(); };
  const ev = (ago, id, inputTokens) => recordEvent({ "timestamp-utc": `${iso(ago)}T12:00:00.000Z`, logtype: "request-stats", correlationId: id, endpoint: "plan", upstreamModel: "pm", tokens: { inputTokens } });
  addPrice({ provider: "plan", name: "pm", from: "2000-01-01", input: 1000 }); // $1000 per M input tokens = $0.001 per token
  addSubscription({ provider: "plan", from: iso(5), fee: 30, credit: 90 }); // budget $3/day
  // 4 days ago idle; 3, 2, 1 days ago each burn $5 (5000 tokens) in a 1:4 split, over the $3 budget
  for (const ago of [3, 2, 1]) { ev(ago, `a${ago}`, 1000); ev(ago, `b${ago}`, 4000); }

  const cell = (out, day, col) => {
    const rows = out.split("\n").filter((l) => l.includes(`| ${day} | plan |`));
    const head = out.split("\n")[0].split("|").map((s) => s.trim());
    return rows.map((r) => Number(r.split("|")[head.indexOf(col)]));
  };
  const out = statsTable({ days: 6, by: "day,endpoint" });
  const day1 = iso(1);
  assert.ok(Math.abs(cell(out, day1, "costUsd")[0] - 30 / dim(day1)) < 1e-4, "a plan day's cost is exactly its fee share");
  assert.ok(Math.abs(cell(out, day1, "creditUsd")[0] - 5) < 1e-4, "credit stays the token-priced value");
  // plan starts 5 days ago: idle on days 5 and 4 ago and today (no events), $30/30 = $1 each
  const idleFee = [5, 4, 0].reduce((s, ago) => s + 30 / dim(iso(ago)), 0).toFixed(4); // per-day share depends on that month's length
  assert.ok(out.includes(`unused plan plan fee: $${idleFee} over 3 idle days`), "idle days' fee is reported, not spread over busy days");

  const b = burnReport({ days: 8 });
  assert.strictEqual(b.over, true, "3 days over budget = over");
  assert.match(b.text, /3 days in a row over — OVER BUDGET/);
  assert.match(out, /WARNING plan: /, "stats carries the warning too");

  addSubscription({ provider: "plan", from: iso(0), fee: 30, credit: 900 }); // bigger allowance from today; earlier plan ends yesterday
  assert.strictEqual(subscriptionLookup()("plan", iso(1)).credit, 90);
  assert.strictEqual(subscriptionLookup()("plan", iso(0)).credit, 900);
}

// peak window: Mon-Fri 12:00-18:00 UTC at peak_* rates, everything else off-peak (2030-01-01 is a Tuesday)
{
  const { addPrice, priceLookup } = await import("./lib/db.js");
  const pm = addPrice({ provider: "peakprov", name: "peak-model", from: "2030-01-01", input: 0.15, cacheRead: 0.003, output: 0.6,
    peak: { input: 0.3, cacheRead: 0.006, output: 1.2, days: "1-5", hours: "12-18" } }).providerModelId;
  const at = priceLookup();
  const off = { in: 0.15, cr: 0.003, cw: 0, out: 0.6 }, peak = { in: 0.3, cr: 0.006, cw: 0, out: 1.2 };
  assert.deepStrictEqual(at(pm, "2030-01-01T11:59:59.999Z"), off, "just before the window");
  assert.deepStrictEqual(at(pm, "2030-01-01T12:00:00.000Z"), peak, "window start is inclusive");
  assert.deepStrictEqual(at(pm, "2030-01-01T17:59:59.999Z"), peak, "last millisecond of the window");
  assert.deepStrictEqual(at(pm, "2030-01-01T18:00:00.000Z"), off, "window end is exclusive");
  assert.deepStrictEqual(at(pm, "2030-01-04T13:00:00.000Z"), peak, "Friday is a peak day");
  assert.deepStrictEqual(at(pm, "2030-01-05T13:00:00.000Z"), off, "Saturday is off-peak all day");
  assert.deepStrictEqual(at(pm, "2030-01-06T13:00:00.000Z"), off, "Sunday (getUTCDay 0) is off-peak all day");
  assert.deepStrictEqual(at(pm, "2030-01-07T12:30:00.000Z"), peak, "Monday is a peak day");
  assert.deepStrictEqual(at(pm, "2030-01-01"), off, "a date-only lookup is never peak");
}

// request context breakdown (lib/breakdown.js): segments by kind, XML-tagged sections, ceil(bytes/4) units
{
  const { breakdownBody } = await import("./lib/breakdown.js");
  const body = {
    model: "m",
    system: [{ type: "text", text: "S".repeat(40) }],
    tools: [{ name: "t", description: "d".repeat(30), input_schema: { type: "object" } }],
    messages: [
      { role: "user", content: [{ type: "text", text: `<briefing>${"b".repeat(20)}</briefing><recent-turns>r</recent-turns>hello <context timezone="UTC" />` }] },
      { role: "assistant", content: [{ type: "thinking", thinking: "t".repeat(8) }, { type: "text", text: "a".repeat(9) }, { type: "tool_use", id: "1", name: "run", input: { x: 1 } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "1", content: [{ type: "text", text: "R".repeat(100) }] }, { type: "image", source: { type: "base64", data: "I".repeat(12) } }] },
    ],
  };
  const r = breakdownBody(body);
  assert.strictEqual(r.messageCount, 3);
  assert.strictEqual(r.segments.system, 10, "40 bytes -> 10 units");
  assert.strictEqual(r.segments["tag:briefing"], Math.ceil(("<briefing>".length + 20 + "</briefing>".length) / 4));
  assert.ok(r.segments["tag:recent-turns"] > 0 && r.segments["tag:context"] > 0, "tagged sections get their own buckets, self-closing included");
  assert.strictEqual(r.segments.user_text, Math.ceil("hello ".length / 4), "text outside tags is plain user_text");
  assert.strictEqual(r.segments.thinking, 2);
  assert.strictEqual(r.segments.assistant_text, 3, "9 bytes rounds up to 3");
  assert.strictEqual(r.segments.tool_result, 25);
  assert.strictEqual(r.segments.image, 3);
  assert.ok(r.segments.tools > 0 && r.segments.tool_use > 0 && r.segments.structure > 0);
  assert.strictEqual(r.totalUnits, Math.ceil(Buffer.byteLength(JSON.stringify(body)) / 4));
  assert.deepStrictEqual(breakdownBody({ model: "m", messages: [{ role: "user", content: "plain" }], system: "sys" }).segments.system, 1, "string system + string content accepted");
}

// bind address: --host flag > PREFIXROUTER_HOST > config.host > unset (all interfaces, as before)
{
  assert.strictEqual(resolveBindHost({ env: {}, config: {} }), undefined, "unset keeps the historical all-interfaces default");
  assert.strictEqual(resolveBindHost({ env: {}, config: { host: "127.0.0.1" } }), "127.0.0.1");
  assert.strictEqual(resolveBindHost({ env: { PREFIXROUTER_HOST: "10.0.0.5" }, config: { host: "127.0.0.1" } }), "10.0.0.5", "env beats config");
  assert.strictEqual(resolveBindHost({ flag: "::1", env: { PREFIXROUTER_HOST: "10.0.0.5" }, config: {} }), "::1", "flag beats env");
  assert.strictEqual(resolveBindHost({ flag: "  ", env: { PREFIXROUTER_HOST: "" }, config: { host: " " } }), undefined, "blank values are ignored");

  const { startServer } = await import("./server.js");
  const bound = startServer(0, "127.0.0.1");
  await new Promise((resolve) => bound.on("listening", resolve));
  assert.strictEqual(bound.address().address, "127.0.0.1", "server binds only to the requested address");
  const status = await new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port: bound.address().port, path: "/status" }, (res) => { res.resume(); resolve(res.statusCode); }).on("error", reject);
  });
  assert.strictEqual(status, 200, "reachable on the bound address");
  bound.close();
}

// debug dump of the last outgoing request: off by default, private when enabled.
// (It used to be written unconditionally to a fixed world-readable file in /tmp.)
{
  const legacy = "/tmp/prefixrouter-last-request.json";
  const before = fs.existsSync(legacy) ? fs.statSync(legacy).mtimeMs : null;
  const upstream = await new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "x", choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: {} }));
      });
    });
    server.listen(0, () => resolve(server));
  });
  const tmpCfg = path.join(os.tmpdir(), `prefixrouter-dump-test-${process.pid}.json`);
  process.env.PREFIXROUTER_CONFIG = tmpCfg;
  const { saveConfig } = await import("./lib/config.js");
  saveConfig({
    port: 0,
    endpoints: { oa: { target: `http://localhost:${upstream.address().port}`, shapes: ["openai"] } },
    rules: [{ match: "oa/*", endpoint: "oa", stripPrefix: true }],
  });
  const { startServer } = await import("./server.js");
  const srv = startServer(0, "127.0.0.1");
  await new Promise((resolve) => srv.on("listening", resolve));
  const post = () => new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port: srv.address().port, path: "/v1/messages", method: "POST", headers: { "content-type": "application/json" } },
      (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
    r.on("error", reject);
    r.end(JSON.stringify({ model: "oa/m", messages: [{ role: "user", content: "secret prompt" }] }));
  });

  delete process.env.PREFIXROUTER_DEBUG_LAST_REQUEST;
  assert.strictEqual(await post(), 200);
  const after = fs.existsSync(legacy) ? fs.statSync(legacy).mtimeMs : null;
  assert.strictEqual(after, before, "no request dump is written unless explicitly enabled");

  const dump = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "prefixrouter-dump-")), "last.json");
  process.env.PREFIXROUTER_DEBUG_LAST_REQUEST = dump;
  assert.strictEqual(await post(), 200);
  assert.ok(fs.readFileSync(dump, "utf8").includes("secret prompt"), "enabled dump holds the outgoing request");
  assert.strictEqual(fs.statSync(dump).mode & 0o777, 0o600, "enabled dump is private to its owner");
  delete process.env.PREFIXROUTER_DEBUG_LAST_REQUEST;
  srv.close();
  upstream.close();
  fs.unlinkSync(tmpCfg);
}

// per-deployment token authentication (auth.mode "token")
{
  const received = [];
  const upstream = await new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        received.push({ headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "x", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], model: "x", stop_reason: "end_turn", usage: {} }));
      });
    });
    server.listen(0, () => resolve(server));
  });

  const work = fs.mkdtempSync(path.join(os.tmpdir(), "prefixrouter-auth-"));
  const tokensFile = path.join(work, "tokens.json");
  const cfgFile = path.join(work, "config.json");
  const tokenOut = path.join(work, "dep-a.token");
  const writeCfg = (auth) => fs.writeFileSync(cfgFile, JSON.stringify({
    port: 0, auth,
    endpoints: { up: { target: `http://localhost:${upstream.address().port}`, shapes: ["anthropic"] } },
    rules: [{ match: "pass/*", endpoint: "up", stripPrefix: true }],
  }));
  process.env.PREFIXROUTER_CONFIG = cfgFile;
  process.env.PREFIXROUTER_TOKENS_FILE = tokensFile;
  writeCfg({ mode: "token" });

  addToken({ file: tokensFile, id: "dep-a", tenantId: "tenant-a", deploymentId: "depl-a1", hostId: "hive", outFile: tokenOut });
  const tokenA = fs.readFileSync(tokenOut, "utf8").trim();
  assert.strictEqual(fs.statSync(tokenOut).mode & 0o777, 0o600, "token file is private");
  assert.strictEqual(fs.statSync(tokensFile).mode & 0o777, 0o600, "tokens file is private");
  assert.ok(!fs.readFileSync(tokensFile, "utf8").includes(tokenA), "plaintext token is never stored");
  assert.ok(fs.readFileSync(tokensFile, "utf8").includes(hashToken(tokenA)), "only the hash is stored");
  assert.throws(() => addToken({ file: tokensFile, id: "dep-a", tenantId: "t", deploymentId: "d", outFile: path.join(work, "x") }), /already exists/);
  assert.throws(() => addToken({ file: tokensFile, id: "dep-b", tenantId: "t", deploymentId: "d", outFile: tokenOut }), { code: "EEXIST" }, "never overwrites an existing token file");
  assert.deepStrictEqual(listTokens(tokensFile).map((t) => t.id), ["dep-a"]);

  const { startServer } = await import("./server.js");
  const srv = startServer(0, "127.0.0.1");
  await new Promise((resolve) => srv.on("listening", resolve));
  const port = srv.address().port;
  const call = (method, p, headers = {}, body) => new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port, path: p, method, headers: { "content-type": "application/json", ...headers } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
    });
    r.on("error", reject);
    r.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const msg = { model: "pass/x", messages: [{ role: "user", content: "hi" }] };

  assert.strictEqual((await call("POST", "/v1/messages", {}, msg)).status, 401, "no token -> 401");
  assert.strictEqual((await call("POST", "/v1/messages", { [TOKEN_HEADER]: "garbage" }, msg)).status, 401, "malformed token -> 401");
  const wrongSecret = tokenA.split(".").slice(0, 2).join(".") + ".AAAA";
  assert.strictEqual((await call("POST", "/v1/messages", { [TOKEN_HEADER]: wrongSecret }, msg)).status, 401, "right id, wrong secret -> 401");
  assert.strictEqual((await call("POST", "/v1/messages", { authorization: `Bearer ${tokenA}` }, msg)).status, 401, "token in the wrong header does not count");
  assert.strictEqual((await call("GET", "/status")).status, 401, "GET /status needs a token too");
  assert.strictEqual((await call("GET", "/")).status, 401, "GET / (config disclosure) needs a token too");
  assert.strictEqual(received.length, 0, "nothing reaches the upstream without a valid token");

  const ok = await call("POST", "/v1/messages", { [TOKEN_HEADER]: tokenA, "x-agent-group": "claims-to-be-someone", "x-tenant-id": "evil-tenant" }, msg);
  assert.strictEqual(ok.status, 200, "valid token is routed");
  assert.strictEqual(received.length, 1);
  assert.ok(!(TOKEN_HEADER in received[0].headers), "the deployment token is never forwarded upstream");
  assert.ok(!JSON.stringify(received[0]).includes(tokenA), "the token appears nowhere in the upstream request");
  assert.strictEqual((await call("GET", "/status", { [TOKEN_HEADER]: tokenA })).status, 200, "GET /status works with a token");

  // revocation takes effect without a restart
  revokeToken({ file: tokensFile, id: "dep-a" });
  assert.strictEqual((await call("POST", "/v1/messages", { [TOKEN_HEADER]: tokenA }, msg)).status, 401, "revoked token -> 401");
  assert.strictEqual(received.length, 1);

  // verified identity comes from the token record, never from caller headers; secrets stay out of logs
  const logDir = process.env.PREFIXROUTER_LOG_DIR;
  const logText = fs.readdirSync(logDir).filter((f) => f.endsWith(".jsonl")).map((f) => fs.readFileSync(path.join(logDir, f), "utf8")).join("");
  const lines = logText.trim().split("\n").map((l) => JSON.parse(l));
  const served = lines.filter((l) => l.logtype === "request-start" && l.authTokenId === "dep-a");
  assert.ok(served.length >= 1 && served.every((l) => l.tenantId === "tenant-a" && l.deploymentId === "depl-a1"), "log lines carry the verified identity");
  assert.ok(!logText.includes("evil-tenant"), "a caller-supplied tenant header is ignored");
  assert.ok(lines.some((l) => l.logtype === "auth_failure" && l.reason === "missing_token"));
  assert.ok(lines.some((l) => l.logtype === "auth_failure" && l.reason === "token_revoked" && l.authTokenId === "dep-a"));
  assert.ok(!logText.includes(tokenA) && !logText.includes(wrongSecret), "no token value is ever logged");

  // a broken auth setting fails closed instead of serving unauthenticated
  writeCfg({ mode: "bogus" });
  assert.strictEqual((await call("POST", "/v1/messages", {}, msg)).status, 500);
  // auth off (the default) leaves everything open, as on main
  writeCfg({ mode: "off" });
  assert.strictEqual((await call("POST", "/v1/messages", {}, msg)).status, 200);
  writeCfg(undefined);
  assert.strictEqual((await call("POST", "/v1/messages", {}, msg)).status, 200, "no auth block -> off");

  delete process.env.PREFIXROUTER_TOKENS_FILE;
  srv.close();
  upstream.close();
  fs.rmSync(work, { recursive: true, force: true });
}

// sealed, append-only inference ledger
{
  const day = (h, m = 0) => new Date(Date.UTC(2026, 10, 14, h, m, 5));
  // settings and segment alignment
  assert.strictEqual(ledgerSettings({}, {}), null, "off unless configured");
  assert.throws(() => ledgerSettings({ ledger: { dir: "/x" } }, {}), /hostId/);
  assert.throws(() => ledgerSettings({ ledger: { dir: "/x", hostId: "h", segmentMinutes: 7 } }, {}), /divides a day/);
  assert.strictEqual(segmentStart(day(12, 34), 60).toISOString(), "2026-11-14T12:00:00.000Z");
  assert.strictEqual(segmentStart(day(12, 34), 15).toISOString(), "2026-11-14T12:30:00.000Z");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prefixrouter-ledger-"));
  function root_for_settings() { return root; }
  const cfg = { ledger: { dir: root, hostId: "hive" } };
  const line = (extra = {}) => ({
    "timestamp-utc": day(12, 10).toISOString(), logtype: "request-stats", correlationId: "c1", model: "oa/m", upstreamModel: "m",
    endpoint: "oa", status: 200, ttftMs: 40, ttcMs: 900, tokens: { inputTokens: 10, cacheReadInputTokens: 3, cacheCreationInputTokens: 2, outputTokens: 7 },
    costUsd: 0.001, tenantId: "tenant-a", deploymentId: "depl-a1", authTokenId: "dep-a", agentGroup: "claimed-group", sessionId: "s1", ...extra,
  });

  // a fixed identity for a single-tenant instance fills in when there is no verified token identity
  assert.throws(() => ledgerSettings({ ledger: { dir: "/x", hostId: "h", identity: { tenantId: "Bad Id" } } }, {}), /identity.tenantId/);
  const withId = toLedgerEvent({ "timestamp-utc": "t", logtype: "request-stats" }, "hive", { tenantId: "user-a", deploymentId: "depl-a" });
  assert.deepStrictEqual([withId.tenantId, withId.deploymentId], ["user-a", "depl-a"], "static identity applies when the request is unauthenticated");
  const verified = toLedgerEvent({ "timestamp-utc": "t", logtype: "request-stats", tenantId: "from-token", deploymentId: "d-token" }, "hive", { tenantId: "user-a", deploymentId: "depl-a" });
  assert.deepStrictEqual([verified.tenantId, verified.deploymentId], ["from-token", "d-token"], "a verified token identity takes precedence");
  assert.deepStrictEqual(ledgerSettings({ ledger: { dir: root_for_settings(), hostId: "h", identity: { tenantId: "u1" } } }, {}).identity, { tenantId: "u1" });

  // disabled: nothing is written
  recordLedger(line(), {}, day(12, 10));
  assert.ok(!fs.existsSync(path.join(root, "active")), "no ledger files unless configured");

  // only inference outcomes are recorded; retried attempts are separate events with distinct ids
  recordLedger({ ...line(), logtype: "request-start" }, cfg, day(12, 10));
  recordLedger({ ...line(), logtype: "failure" }, cfg, day(12, 10));
  assert.ok(!fs.existsSync(path.join(root, "active")), "request-start and failure are not ledger events");
  recordLedger(line({ logtype: "retry_failure", attempt: 1, status: undefined, tokens: undefined, costUsd: undefined, errorCode: "ECONNREFUSED" }), cfg, day(12, 10));
  recordLedger(line({ logtype: "retry_failure", attempt: 2, status: undefined, tokens: undefined, costUsd: undefined, errorCode: "ECONNREFUSED" }), cfg, day(12, 11));
  recordLedger(line(), cfg, day(12, 12));
  const activeDir = path.join(root, "active");
  assert.deepStrictEqual(fs.readdirSync(activeDir), ["20261114T1200Z.jsonl"], "one active file per period");
  const events = fs.readFileSync(path.join(activeDir, "20261114T1200Z.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.strictEqual(events.length, 3);
  assert.strictEqual(new Set(events.map((e) => e.eventId)).size, 3, "every attempt has its own eventId");
  const done = events[2];
  assert.deepStrictEqual([done.hostId, done.tenantId, done.deploymentId, done.authTokenId, done.provider, done.status], ["hive", "tenant-a", "depl-a1", "dep-a", "oa", 200]);
  assert.deepStrictEqual(done.tokens, { input: 10, cacheRead: 3, cacheCreation: 2, output: 7 });
  assert.deepStrictEqual(done.claimed, { agentGroup: "claimed-group", sessionId: "s1" }, "claims are kept apart from verified identity");
  assert.strictEqual(events[0].status, "error", "a failed attempt is recorded as an error");
  const text = JSON.stringify(events);
  assert.ok(!/content|messages|prompt|token\b/i.test(Object.keys(done).join(" ")), "no content fields");

  // nothing is sealed while the period is still open
  assert.deepStrictEqual(sealDue(cfg, day(12, 59)), []);
  assert.ok(!fs.existsSync(path.join(root, "sealed")));

  // sealing after the period ends: atomic, hashed, read-only, manifest-backed
  const sealed = sealDue(cfg, day(13, 0));
  assert.strictEqual(sealed.length, 1);
  assert.ok(sealed[0].endsWith(path.join("sealed", "hosts", "hive", "2026", "11", "14", "1200.jsonl")));
  assert.strictEqual(fs.statSync(sealed[0]).mode & 0o777, 0o440, "sealed segment is read-only");
  assert.deepStrictEqual(fs.readdirSync(activeDir), [], "active file is gone once sealed");
  const manifest = JSON.parse(fs.readFileSync(sealed[0].replace(/\.jsonl$/, ".manifest.json"), "utf8"));
  assert.strictEqual(manifest.eventCount, 3);
  assert.strictEqual(manifest.sha256.length, 64);
  assert.deepStrictEqual(sealDue(cfg, day(14, 0)), [], "sealing again is a no-op");
  assert.deepStrictEqual(verifySealed(root), { checked: 1, problems: [] });

  // tampering with a sealed segment is detected
  fs.chmodSync(sealed[0], 0o640);
  fs.appendFileSync(sealed[0], '{"forged":true}\n');
  const bad = verifySealed(root);
  assert.ok(bad.problems.some((p) => /sha256 mismatch/.test(p)) && bad.problems.some((p) => /size/.test(p)), "forged edit is reported");

  // crash recovery: an old active file with a partial last line is sealed without it
  const crashed = path.join(root, "active", "20261114T1300Z.jsonl");
  const good = JSON.stringify(toLedgerEvent(line(), "hive"));
  fs.writeFileSync(crashed, good + "\n" + good.slice(0, 20));
  const rec = recoverOnStartup(cfg, day(15, 0));
  assert.strictEqual(rec.sealed.length, 1);
  const m2 = JSON.parse(fs.readFileSync(rec.sealed[0].replace(/\.jsonl$/, ".manifest.json"), "utf8"));
  assert.strictEqual(m2.eventCount, 1);
  assert.strictEqual(m2.droppedPartialBytes, 20, "the partial line is dropped and counted");
  // the current period's file keeps being appended to after a restart, tail repaired
  const cur = path.join(root, "active", "20261114T1500Z.jsonl");
  fs.writeFileSync(cur, good + "\n" + good.slice(0, 5));
  recoverOnStartup(cfg, day(15, 30));
  assert.ok(fs.readFileSync(cur, "utf8").endsWith("\n") && fs.readFileSync(cur, "utf8").trim().split("\n").length === 1);

  // end to end: a routed request becomes a ledger event with verified identity and no prompt text
  const upstream = await new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "x", type: "message", role: "assistant", content: [{ type: "text", text: "reply-secret" }], model: "x", stop_reason: "end_turn", usage: { input_tokens: 11, output_tokens: 5 } }));
      });
    });
    server.listen(0, () => resolve(server));
  });
  const e2e = fs.mkdtempSync(path.join(os.tmpdir(), "prefixrouter-ledger-e2e-"));
  const cfgFile = path.join(e2e, "config.json");
  fs.writeFileSync(cfgFile, JSON.stringify({
    port: 0, auth: { mode: "token" }, ledger: { dir: path.join(e2e, "ledger"), hostId: "hive-test" },
    endpoints: { up: { target: `http://localhost:${upstream.address().port}`, shapes: ["anthropic"] } },
    rules: [{ match: "pass/*", endpoint: "up", stripPrefix: true }],
  }));
  process.env.PREFIXROUTER_CONFIG = cfgFile;
  process.env.PREFIXROUTER_TOKENS_FILE = path.join(e2e, "tokens.json");
  const tokOut = path.join(e2e, "t.token");
  addToken({ file: process.env.PREFIXROUTER_TOKENS_FILE, id: "dep-z", tenantId: "tenant-z", deploymentId: "depl-z1", outFile: tokOut });
  const tok = fs.readFileSync(tokOut, "utf8").trim();
  const { startServer } = await import("./server.js");
  const srv = startServer(0, "127.0.0.1");
  await new Promise((resolve) => srv.on("listening", resolve));
  const status = await new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port: srv.address().port, path: "/v1/messages", method: "POST", headers: { "content-type": "application/json", [TOKEN_HEADER]: tok, "x-agent-group": "g1", "x-session-id": "sess9" } },
      (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
    r.on("error", reject);
    r.end(JSON.stringify({ model: "pass/x", messages: [{ role: "user", content: "prompt-secret" }] }));
  });
  assert.strictEqual(status, 200);
  const activeFiles = fs.readdirSync(path.join(e2e, "ledger", "active"));
  assert.strictEqual(activeFiles.length, 1);
  const raw = fs.readFileSync(path.join(e2e, "ledger", "active", activeFiles[0]), "utf8");
  const ev = JSON.parse(raw.trim().split("\n")[0]);
  assert.deepStrictEqual([ev.hostId, ev.tenantId, ev.deploymentId, ev.authTokenId, ev.status, ev.provider], ["hive-test", "tenant-z", "depl-z1", "dep-z", 200, "up"]);
  assert.deepStrictEqual(ev.claimed, { agentGroup: "g1", sessionId: "sess9" });
  assert.strictEqual(ev.tokens.input, 11);
  assert.ok(!raw.includes("prompt-secret") && !raw.includes("reply-secret") && !raw.includes(tok), "ledger holds no prompts, replies or tokens");
  delete process.env.PREFIXROUTER_TOKENS_FILE;
  srv.close();
  upstream.close();
  fs.rmSync(e2e, { recursive: true, force: true });
  fs.rmSync(root, { recursive: true, force: true });
}

// outbound proxy wiring (what a credential-injecting proxy such as OneCLI needs):
// credentials in HTTPS_PROXY reach the proxy as Proxy-Authorization, and NO_PROXY bypasses it.
{
  const connects = [];
  const proxy = http.createServer();
  proxy.on("connect", (req, socket) => {
    connects.push({ target: req.url, auth: req.headers["proxy-authorization"] });
    socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); }); });

  const work = fs.mkdtempSync(path.join(os.tmpdir(), "prefixrouter-proxy-"));
  const cfg = path.join(work, "config.json");
  fs.writeFileSync(cfg, JSON.stringify({
    endpoints: { remote: { target: "https://provider.invalid", shapes: ["anthropic"] } },
    rules: [{ match: "remote/*", endpoint: "remote", stripPrefix: true }],
  }));

  async function throughRouter(extraEnv) {
    const port = await freePort();
    const child = spawn(process.execPath, ["--use-env-proxy", "cli.js", "serve", "--port", String(port), "--host", "127.0.0.1"], {
      env: { PATH: process.env.PATH, HOME: work, PREFIXROUTER_CONFIG: cfg, PREFIXROUTER_LOG_DIR: path.join(work, "logs"), NODE_NO_WARNINGS: "1", ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    await new Promise((resolve, reject) => {
      child.stdout.on("data", (d) => String(d).includes("listening") && resolve());
      child.on("exit", () => reject(new Error("router exited early")));
      setTimeout(() => reject(new Error("router did not start")), 10000);
    });
    const status = await new Promise((resolve, reject) => {
      const r = http.request({ host: "127.0.0.1", port, path: "/v1/messages", method: "POST", headers: { "content-type": "application/json" } },
        (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
      r.on("error", reject);
      r.end(JSON.stringify({ model: "remote/m", messages: [{ role: "user", content: "hi" }] }));
    });
    child.kill();
    return status;
  }

  const proxyUrl = `http://x:secret-token@127.0.0.1:${proxy.address().port}`;
  await throughRouter({ HTTPS_PROXY: proxyUrl });
  assert.ok(connects.length >= 1, "the request went through the proxy (a failed connection is retried, so possibly several times)");
  const expectedAuth = "Basic " + Buffer.from("x:secret-token").toString("base64");
  assert.ok(connects.every((c) => c.target === "provider.invalid:443" && c.auth === expectedAuth), "every connection carries the credentials from the proxy URL as Proxy-Authorization");

  const before = connects.length;
  await throughRouter({ HTTPS_PROXY: proxyUrl, NO_PROXY: "provider.invalid" });
  assert.strictEqual(connects.length, before, "NO_PROXY bypasses the proxy");

  proxy.close();
  fs.rmSync(work, { recursive: true, force: true });
}

// OneCLI setup: fetch the agent's proxy credential and CA with the API key, store only those.
{
  const { onecliSetup, proxyUrlFrom, OneCliError } = await import("./lib/onecli.js");
  const API_KEY = "test-api-key-should-never-appear";
  const TOKEN = "agent-token-abc123";
  const CA = "-----BEGIN CERTIFICATE-----\nMIIBfake\n-----END CERTIFICATE-----";
  const seen = [];
  let existing = false;
  let mode = "ok";
  const onecli = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization });
    if (req.headers.authorization !== `Bearer ${API_KEY}`) { res.writeHead(401).end(); return; }
    if (mode === "redirect") { res.writeHead(302, { location: "http://127.0.0.1:1/steal" }).end(); return; }
    if (req.method === "POST" && req.url === "/v1/agents") {
      res.writeHead(existing ? 409 : 201, { "content-type": "application/json" }).end("{}");
      existing = true;
    } else if (req.method === "GET" && req.url === "/v1/container-config?agent=prefixrouter") {
      const env = mode === "notoken" ? { HTTPS_PROXY: "http://host.docker.internal:10255" } : { HTTPS_PROXY: `http://x:${TOKEN}@host.docker.internal:10255`, NODE_EXTRA_CA_CERTS: "/tmp/ca.pem" };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ env, caCertificate: CA, caCertificateContainerPath: "/tmp/ca.pem" }));
    } else { res.writeHead(404).end(); }
  });
  await new Promise((r) => onecli.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${onecli.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prefixrouter-onecli-"));
  const envFile = path.join(dir, "proxy.env");
  const caFile = path.join(dir, "ca.pem");
  const args = { url, apiKey: API_KEY, identifier: "prefixrouter", name: "PrefixRouter", proxy: "127.0.0.1:10255", envFile, caFile };

  const first = await onecliSetup(args);
  assert.strictEqual(first.created, true, "a missing agent is created");
  assert.ok(seen.every((r) => r.auth === `Bearer ${API_KEY}`), "the API key is sent as a bearer token");
  const envText = fs.readFileSync(envFile, "utf8");
  assert.ok(envText.includes(`HTTPS_PROXY=http://x:${TOKEN}@127.0.0.1:10255\n`), "proxy URL carries the agent token and the host-side address");
  assert.ok(!envText.includes("host.docker.internal"), "the container-side gateway address is not used");
  assert.ok(envText.includes(`NODE_EXTRA_CA_CERTS=${caFile}\n`), "env file points at the CA written beside it");
  assert.strictEqual(fs.statSync(envFile).mode & 0o777, 0o600, "env file is private");
  assert.strictEqual(fs.statSync(caFile).mode & 0o777, 0o644, "CA file is readable");
  assert.ok(fs.readFileSync(caFile, "utf8").includes("BEGIN CERTIFICATE"));
  assert.ok(!envText.includes(API_KEY) && !fs.readFileSync(caFile, "utf8").includes(API_KEY), "the API key is not stored");

  assert.strictEqual((await onecliSetup(args)).created, false, "an existing agent (409) is fine");

  mode = "notoken";
  await assert.rejects(() => onecliSetup(args), /no access token/, "a config without a token is refused");
  mode = "ok";
  await assert.rejects(() => onecliSetup({ ...args, apiKey: "wrong" }), (e) => e instanceof OneCliError && /refused the API key/.test(e.message) && !e.message.includes("wrong-"), "a bad key is refused without echoing it");
  mode = "redirect";
  await assert.rejects(() => onecliSetup(args), OneCliError, "a redirect is not followed (the key must not leave the origin)");
  mode = "ok";
  await assert.rejects(() => onecliSetup({ ...args, proxy: "not a proxy" }), /host:port/);
  await assert.rejects(() => onecliSetup({ ...args, envFile: "relative.env" }), /absolute/);
  assert.throws(() => proxyUrlFrom({ env: { HTTPS_PROXY: "http://x:bad$token@h:1" } }, "127.0.0.1:1"), OneCliError);

  // through the real CLI: the key arrives on stdin and nothing secret is printed
  const outEnv = path.join(dir, "cli.env");
  const outCa = path.join(dir, "cli-ca.pem");
  const run = await new Promise((resolve) => {
    const c = spawn(process.execPath, ["cli.js", "onecli-setup", "--url", url, "--agent", "prefixrouter", "--proxy", "127.0.0.1:10255", "--env-out", outEnv, "--ca-out", outCa], { stdio: ["pipe", "pipe", "pipe"], env: { PATH: process.env.PATH, PREFIXROUTER_LOG_DIR: process.env.PREFIXROUTER_LOG_DIR } });
    let out = "";
    c.stdout.on("data", (d) => (out += d)); c.stderr.on("data", (d) => (out += d));
    c.on("close", (code) => resolve({ code, out }));
    c.stdin.end(API_KEY + "\n");
  });
  assert.strictEqual(run.code, 0, run.out);
  assert.ok(!run.out.includes(API_KEY) && !run.out.includes(TOKEN), "the CLI never prints the API key or the token");
  assert.ok(fs.readFileSync(outEnv, "utf8").includes(TOKEN));

  onecli.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log("all tests passed");
