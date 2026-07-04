import http from "node:http";
import crypto from "node:crypto";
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

async function handleMessages(req, res, config) {
  const raw = await readBody(req);
  const body = JSON.parse(raw);
  const rule = findRule(config.rules, body.model);
  if (!rule) {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: `No routing rule matches model "${body.model}"` } }));
    return;
  }
  const endpoint = resolveEndpoint(config, rule);
  if (!endpoint) {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: `Rule "${rule.match}" references unknown endpoint "${rule.endpoint}"` } }));
    return;
  }
  const upModel = upstreamModel(rule, body.model);
  const apiKey = apiKeyFor(rule, endpoint);

  const shape = resolveShape(endpoint);
  if (!shape) {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: `Endpoint "${rule.endpoint}" has no supported shape (accepts: ${endpoint.shapes.join(", ")})` } }));
    return;
  }

  if (shape === "anthropic") {
    const upstreamBody = { ...body, model: upModel };
    const headers = { "content-type": "application/json", "anthropic-version": "2023-06-01" };
    if (apiKey) headers["x-api-key"] = apiKey;
    const upstream = await fetch(`${endpoint.target}/v1/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify(upstreamBody),
    });
    res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") || "application/json" });
    if (upstream.body) {
      for await (const chunk of upstream.body) res.write(chunk);
    }
    res.end();
    return;
  }

  if (shape === "openai") {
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
    return;
  }
}

// Embeddings have only one real shape (OpenAI's {model, input}), so there's no
// translation to do -- just resolve the rule/endpoint/credentials and forward.
async function handleEmbeddings(req, res, config) {
  const raw = await readBody(req);
  const body = JSON.parse(raw);
  const rule = findRule(config.rules, body.model);
  if (!rule) {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: `No routing rule matches model "${body.model}"` } }));
    return;
  }
  const endpoint = resolveEndpoint(config, rule);
  if (!endpoint) {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: `Rule "${rule.match}" references unknown endpoint "${rule.endpoint}"` } }));
    return;
  }
  const upModel = upstreamModel(rule, body.model);
  const apiKey = apiKeyFor(rule, endpoint);
  const headers = { "content-type": "application/json" };
  if (apiKey) headers["authorization"] = `Bearer ${apiKey}`;
  const upstream = await fetch(`${endpoint.target}/v1/embeddings`, {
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

export function startServer(port) {
  const server = http.createServer(async (req, res) => {
    if (req.method === "POST" && (req.url === "/v1/messages" || req.url === "/v1/embeddings")) {
      const config = loadConfig();
      const handler = req.url === "/v1/messages" ? handleMessages : handleEmbeddings;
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
