import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./lib/config.js";
import { findRule, upstreamModel, resolveEndpoint, resolveShape } from "./lib/match.js";
import { toOpenAIRequest, toAnthropicResponse, createStreamTranslator } from "./lib/translate.js";
import { getProviderTransform } from "./lib/providers/index.js";
import { logRequest, hostOnly, LEVEL } from "./lib/log.js";
import { extractUsage } from "./lib/usage.js";

const DEFAULT_TIMEOUT_MS = 120_000;

// Wraps fetch with an abortable timeout -- without this an upstream that
// accepts the connection but never responds (the Ollama hang case) blocks
// forever with nothing to catch it.
async function fetchWithTimeout(url, opts, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...opts, signal: controller.signal });
  } catch (err) {
    if (err.name === "AbortError") throw new Error(`upstream timeout after ${timeoutMs}ms`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// A rule can override the endpoint's credentials (e.g. a different account per prefix).
function apiKeyFor(rule, endpoint) {
  if (rule.apiKey) return rule.apiKey;
  if (rule.apiKeyEnv) return process.env[rule.apiKeyEnv];
  if (endpoint.apiKey) return endpoint.apiKey;
  if (endpoint.apiKeyEnv) return process.env[endpoint.apiKeyEnv];
  return undefined;
}

// Every request (messages, embeddings, or any other JSON body carrying a
// "model") is routed the same way: find the rule, resolve its endpoint.
function route(body, config) {
  const rule = findRule(config.rules, body.model);
  if (!rule) return { error: `No routing rule matches model "${body.model}"` };
  const endpoint = resolveEndpoint(config, rule);
  if (!endpoint) return { error: `Rule "${rule.match}" references unknown endpoint "${rule.endpoint}"` };
  return { rule, endpoint };
}

const README_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "README.md");

// Self-documenting endpoint: an agent can `curl` this to learn how to use the
// router without being told anything beyond the base URL, including which
// endpoints/rules are actually configured right now (not just the static docs).
function handleReadme(res, config) {
  const readme = fs.readFileSync(README_PATH, "utf8");
  const endpoints = Object.entries(config.endpoints || {})
    .map(([name, e]) => `  ${name.padEnd(12)} -> ${e.target}  [${e.shapes.join(",")}]`)
    .join("\n");
  const rules = config.rules
    .map((r, i) => `  ${i + 1}. ${r.match.padEnd(20)} -> ${r.endpoint}${r.stripPrefix ? "  stripPrefix" : ""}`)
    .join("\n");
  const live = `\n\n---\n\n## Live configuration (this instance)\n\nEndpoints:\n${endpoints}\n\nRules:\n${rules}\n`;
  res.writeHead(200, { "content-type": "text/markdown" });
  res.end(readme + live);
}

function sendError(res, status, message, correlationId) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { message, correlationId } }));
}

// Forwards a request body as-is to the same path on the resolved endpoint, no
// shape translation -- for anything where the wire format already matches
// (embeddings, Anthropic-shape /v1/messages, or any other API path).
async function forward(req, res, path, body, rule, endpoint, correlationId, senderCorrelationId) {
  const upModel = upstreamModel(rule, body.model);
  const apiKey = apiKeyFor(rule, endpoint);
  const headers = { "content-type": "application/json" };
  if (endpoint.shapes.includes("anthropic")) {
    headers["anthropic-version"] = "2023-06-01";
    if (apiKey) headers["x-api-key"] = apiKey;
  } else if (apiKey) {
    headers["authorization"] = `Bearer ${apiKey}`;
  }
  const providerTransform = getProviderTransform(endpoint.requestTransform);
  const outBody = providerTransform?.requestTransform
    ? providerTransform.requestTransform({ ...body, model: upModel })
    : { ...body, model: upModel };
  const outBodyStr = JSON.stringify(outBody);
  const logBase = {
    correlationId,
    "sender-correlation-id": senderCorrelationId,
    model: body.model,
    upstreamModel: upModel,
    endpoint: rule.endpoint,
    target: hostOnly(endpoint.target),
    requestBytes: Buffer.byteLength(outBodyStr),
  };
  const start = Date.now();
  // logtype:"request-start" fires before the fetch, not after -- a request
  // stuck mid-flight (e.g. a stale keep-alive socket that never completes or
  // times out) would otherwise produce zero log lines while hung,
  // indistinguishable from "never attempted." Pair start/end by correlationId.
  logRequest({ ...logBase, logtype: "request-start", level: LEVEL.TRACE });
  let upstream;
  try {
    upstream = await fetchWithTimeout(
      `${endpoint.target}${path}`,
      { method: "POST", headers, body: outBodyStr },
      endpoint.timeoutMs || DEFAULT_TIMEOUT_MS
    );
  } catch (err) {
    logRequest({ ...logBase, status: "error", error: err.message, durationMs: Date.now() - start });
    throw err;
  }
  logRequest({ ...logBase, status: upstream.status, durationMs: Date.now() - start });
  const contentType = upstream.headers.get("content-type") || "application/json";
  res.writeHead(upstream.status, { "content-type": contentType });
  if (upstream.body) {
    if (contentType.includes("application/json")) {
      // Buffer (rather than stream chunk-by-chunk) so we can parse the body
      // for usage/cost after forwarding it -- SSE responses skip this path
      // entirely and keep the low-latency streaming write below.
      const chunks = [];
      for await (const chunk of upstream.body) chunks.push(chunk);
      const buf = Buffer.concat(chunks);
      res.write(buf);
      try {
        logUsage(buf.toString("utf8"), logBase, upModel);
      } catch {
        // not JSON, or no usage field -- nothing to record
      }
    } else {
      for await (const chunk of upstream.body) res.write(chunk);
    }
  }
  res.end();
}

// Parses a response body for usage/cost and writes a companion log line if
// found. Never throws -- a malformed or usage-less body just means no line.
function logUsage(rawBody, logBase, upModel) {
  const json = JSON.parse(rawBody);
  const usage = extractUsage(upModel, json);
  if (!usage) return;
  logRequest({ ...logBase, logtype: "usage", level: LEVEL.INFO, ...usage });
}

async function handleMessages(req, res, config, correlationId, senderCorrelationId) {
  const body = JSON.parse(await readBody(req));
  const { rule, endpoint, error } = route(body, config);
  if (error) {
    logRequest({ correlationId, "sender-correlation-id": senderCorrelationId, model: body.model, status: "routing_error", error });
    return sendError(res, rule ? 500 : 400, error, correlationId);
  }

  const shape = resolveShape(endpoint);
  if (!shape) return sendError(res, 500, `Endpoint "${rule.endpoint}" has no supported shape (accepts: ${endpoint.shapes.join(", ")})`, correlationId);

  if (shape === "anthropic") return forward(req, res, "/v1/messages", body, rule, endpoint, correlationId, senderCorrelationId);

  // shape === "openai": Anthropic <-> OpenAI translation needed both ways
  const upModel = upstreamModel(rule, body.model);
  const apiKey = apiKeyFor(rule, endpoint);
  const oaBody = toOpenAIRequest(body, upModel);
  const headers = { "content-type": "application/json" };
  if (apiKey) headers["authorization"] = `Bearer ${apiKey}`;
  const oaBodyStr = JSON.stringify(oaBody);
  const logBase = {
    correlationId,
    "sender-correlation-id": senderCorrelationId,
    model: body.model,
    upstreamModel: upModel,
    endpoint: rule.endpoint,
    target: hostOnly(endpoint.target),
    requestBytes: Buffer.byteLength(oaBodyStr),
  };
  const start = Date.now();
  // See the matching comment in forward() -- start line closes the "stuck
  // mid-flight produces zero log lines" blind spot.
  logRequest({ ...logBase, logtype: "request-start", level: LEVEL.TRACE });
  let upstream;
  try {
    upstream = await fetchWithTimeout(
      `${endpoint.target}/v1/chat/completions`,
      { method: "POST", headers, body: oaBodyStr },
      endpoint.timeoutMs || DEFAULT_TIMEOUT_MS
    );
  } catch (err) {
    logRequest({ ...logBase, status: "error", error: err.message, durationMs: Date.now() - start });
    throw err;
  }
  logRequest({ ...logBase, status: upstream.status, durationMs: Date.now() - start });

  const providerTransform = getProviderTransform(endpoint.responseTransform);

  if (!oaBody.stream) {
    let oaJson = await upstream.json();
    if (providerTransform) oaJson = providerTransform.responseTransform(oaJson);
    const anthropicJson = toAnthropicResponse(oaJson, body.model);
    res.writeHead(upstream.status, { "content-type": "application/json" });
    res.end(JSON.stringify(anthropicJson));
    const usage = extractUsage(upModel, anthropicJson);
    if (usage) logRequest({ ...logBase, logtype: "usage", level: LEVEL.INFO, ...usage });
    return;
  }

  // Streaming branch below doesn't capture usage: createStreamTranslator
  // (translate.js) hardcodes usage to 0 in its emitted events since the
  // upstream isn't asked for `stream_options.include_usage`. Add that request
  // flag and thread the final usage chunk through if streamed cost/token
  // logging is ever needed.

  res.writeHead(upstream.status, { "content-type": "text/event-stream" });
  const translator = createStreamTranslator(body.model, `msg_${crypto.randomUUID()}`);
  const streamTransform = providerTransform?.createStreamTransform?.();
  let buf = "";
  for await (const chunk of upstream.body) {
    buf += Buffer.from(chunk).toString("utf8");
    let idx;
    while ((idx = buf.indexOf("\n\n")) !== -1) {
      const frame = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const line = frame.split("\n").find((l) => l.startsWith("data: "));
      if (!line) continue;
      const data = line.slice(6);
      if (data === "[DONE]") continue;
      let oaChunk = JSON.parse(data);
      if (streamTransform) oaChunk = streamTransform.transform(oaChunk);
      const events = translator.next(oaChunk);
      for (const e of events) res.write(e);
    }
  }
  for (const e of translator.finish()) res.write(e);
  res.end();
}

// Anything besides /v1/messages (embeddings, rerank, or any future API path a
// provider adds) has no translation defined -- route it and forward as-is.
async function handleGeneric(req, res, config, correlationId, senderCorrelationId) {
  const body = JSON.parse(await readBody(req));
  const { rule, endpoint, error } = route(body, config);
  if (error) {
    logRequest({ correlationId, "sender-correlation-id": senderCorrelationId, model: body.model, status: "routing_error", error });
    return sendError(res, rule ? 500 : 400, error, correlationId);
  }
  return forward(req, res, req.url, body, rule, endpoint, correlationId, senderCorrelationId);
}

export function startServer(port) {
  const server = http.createServer(async (req, res) => {
    if (req.method === "GET" && (req.url === "/readme" || req.url === "/")) {
      return handleReadme(res, loadConfig());
    }
    if (req.method === "POST") {
      const config = loadConfig();
      const correlationId = crypto.randomUUID();
      const senderCorrelationId = req.headers["x-correlation-id"] || undefined;
      res.setHeader("x-request-id", correlationId); // let the caller correlate too, not just the log
      const handler = req.url === "/v1/messages" ? handleMessages : handleGeneric;
      try {
        await handler(req, res, config, correlationId, senderCorrelationId);
      } catch (err) {
        const status = err.message?.includes("upstream timeout") ? 504 : 502;
        if (!res.headersSent) res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: err.message, correlationId } }));
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(port, () => console.log(`PrefixRouter listening on http://localhost:${port}`));
  return server;
}
