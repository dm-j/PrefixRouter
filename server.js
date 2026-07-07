import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./lib/config.js";
import { findRule, upstreamModel, resolveEndpoint, resolveShape } from "./lib/match.js";
import { toOpenAIRequest, toAnthropicResponse, createStreamTranslator } from "./lib/translate.js";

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

function sendError(res, status, message) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { message } }));
}

// Forwards a request body as-is to the same path on the resolved endpoint, no
// shape translation -- for anything where the wire format already matches
// (embeddings, Anthropic-shape /v1/messages, or any other API path).
async function forward(req, res, path, body, rule, endpoint) {
  const upModel = upstreamModel(rule, body.model);
  const apiKey = apiKeyFor(rule, endpoint);
  const headers = { "content-type": "application/json" };
  if (endpoint.shapes.includes("anthropic")) {
    headers["anthropic-version"] = "2023-06-01";
    if (apiKey) headers["x-api-key"] = apiKey;
  } else if (apiKey) {
    headers["authorization"] = `Bearer ${apiKey}`;
  }
  const upstream = await fetch(`${endpoint.target}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ...body, model: upModel }),
  });
  res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") || "application/json" });
  if (upstream.body) {
    for await (const chunk of upstream.body) res.write(chunk);
  }
  res.end();
}

async function handleMessages(req, res, config) {
  const body = JSON.parse(await readBody(req));
  const { rule, endpoint, error } = route(body, config);
  if (error) return sendError(res, rule ? 500 : 400, error);

  const shape = resolveShape(endpoint);
  if (!shape) return sendError(res, 500, `Endpoint "${rule.endpoint}" has no supported shape (accepts: ${endpoint.shapes.join(", ")})`);

  if (shape === "anthropic") return forward(req, res, "/v1/messages", body, rule, endpoint);

  // shape === "openai": Anthropic <-> OpenAI translation needed both ways
  const upModel = upstreamModel(rule, body.model);
  const apiKey = apiKeyFor(rule, endpoint);
  const oaBody = toOpenAIRequest(body, upModel);
  const headers = { "content-type": "application/json" };
  if (apiKey) headers["authorization"] = `Bearer ${apiKey}`;
  const upstream = await fetch(`${endpoint.target}/v1/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify(oaBody),
  });

  if (!oaBody.stream) {
    const oaJson = await upstream.json();
    const anthropicJson = toAnthropicResponse(oaJson, body.model);
    res.writeHead(upstream.status, { "content-type": "application/json" });
    res.end(JSON.stringify(anthropicJson));
    return;
  }

  res.writeHead(upstream.status, { "content-type": "text/event-stream" });
  const translator = createStreamTranslator(body.model, `msg_${crypto.randomUUID()}`);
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
      const events = translator.next(JSON.parse(data));
      for (const e of events) res.write(e);
    }
  }
  for (const e of translator.finish()) res.write(e);
  res.end();
}

// Anything besides /v1/messages (embeddings, rerank, or any future API path a
// provider adds) has no translation defined -- route it and forward as-is.
async function handleGeneric(req, res, config) {
  const body = JSON.parse(await readBody(req));
  const { rule, endpoint, error } = route(body, config);
  if (error) return sendError(res, rule ? 500 : 400, error);
  return forward(req, res, req.url, body, rule, endpoint);
}

export function startServer(port) {
  const server = http.createServer(async (req, res) => {
    if (req.method === "GET" && (req.url === "/readme" || req.url === "/")) {
      return handleReadme(res, loadConfig());
    }
    if (req.method === "POST") {
      const config = loadConfig();
      const handler = req.url === "/v1/messages" ? handleMessages : handleGeneric;
      try {
        await handler(req, res, config);
      } catch (err) {
        if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: err.message } }));
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(port, () => console.log(`PrefixRouter listening on http://localhost:${port}`));
  return server;
}
