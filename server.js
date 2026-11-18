import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./lib/config.js";
import { authenticate, authMode, identityLog } from "./lib/auth.js";
import { ledgerSettings, recoverOnStartup, sealDue } from "./lib/ledger.js";
import { resolveRoute, resolveEndpoint, resolveShape, parseChain } from "./lib/match.js";
import { toOpenAIRequest, toAnthropicResponse, createStreamTranslator } from "./lib/translate.js";
import { getProviderTransform } from "./lib/providers/index.js";
import { logRequest, hostOnly, LEVEL, readTodayEvents, LOG_DIR } from "./lib/log.js";
import { extractUsage } from "./lib/usage.js";
import { breakdownBody } from "./lib/breakdown.js";
import { recordContext, tokensPerUnit } from "./lib/db.js";
import { extractContentMimeTypes, unsupportedMimeTypes } from "./lib/capability.js";
import * as health from "./lib/health.js";
import * as cacheState from "./lib/cacheState.js";
import { checkCache } from "./lib/cacheProbes.js";
import { adviseFromPlan, planUnits } from "./lib/cachePlan.js";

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
  const { rule, model: upModel } = resolveRoute(config.rules, body.model);
  if (!rule) return { error: `No routing rule matches model "${body.model}"` };
  const endpoint = resolveEndpoint(config, rule);
  if (!endpoint) return { error: `Rule "${rule.match}" references unknown endpoint "${rule.endpoint}"` };
  return { rule, endpoint, upModel };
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
async function forward(req, res, path, body, rule, endpoint, upModel, correlationId, senderCorrelationId) {
  const headers = { "content-type": "application/json" };
  if (process.env.PREFIXROUTER_DEBUG_AUTH) {
    console.error("DEBUG incoming auth headers:", {
      authorization: req.headers["authorization"],
      "x-api-key": req.headers["x-api-key"],
    });
  }
  if (endpoint.shapes.includes("anthropic")) {
    headers["anthropic-version"] = req.headers["anthropic-version"] || "2023-06-01";
    if (req.headers["anthropic-beta"]) headers["anthropic-beta"] = req.headers["anthropic-beta"];
    // ponytail: pass the caller's own auth straight through so a Pro-subscription
    // OAuth bearer token stays a Pro request instead of getting rewritten into an
    // API-key request. Only fall back to the configured key when the caller sent none.
    if (req.headers["x-api-key"]) headers["x-api-key"] = req.headers["x-api-key"];
    else if (req.headers["authorization"]) headers["authorization"] = req.headers["authorization"];
    else {
      const apiKey = apiKeyFor(rule, endpoint);
      if (apiKey) headers["x-api-key"] = apiKey;
    }
  } else {
    const apiKey = apiKeyFor(rule, endpoint);
    if (apiKey) headers["authorization"] = `Bearer ${apiKey}`;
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
    simpleName: rule.simpleName,
    agentGroup: req.headers["x-agent-group"],
    sessionId: req.headers["x-session-id"],
    ...identityLog(req),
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
    err.retryable = true; // connection-level failure -- safe to retry / chain onward
    throw err;
  }
  // ttfbMs, not durationMs -- this fires right as fetch() resolves, which is
  // headers-received, not "the request finished." Kept separate from the
  // request-complete log below so a hung-mid-stream request (headers arrive
  // fine, body never finishes) still shows up as two very different numbers
  // instead of one misleading "duration."
  logRequest({ ...logBase, status: upstream.status, ttfbMs: Date.now() - start });
  const contentType = upstream.headers.get("content-type") || "application/json";
  res.writeHead(upstream.status, { "content-type": contentType });
  let ttftMs = null;
  let usage = null;
  let errBody; // first bytes of a non-2xx body, so a bare 502/404 can be told apart after the fact
  if (upstream.body) {
    if (contentType.includes("application/json")) {
      // Buffer (rather than stream chunk-by-chunk) so we can parse the body
      // for usage/cost after forwarding it -- SSE responses skip this path
      // entirely and keep the low-latency streaming write below.
      const chunks = [];
      for await (const chunk of upstream.body) {
        if (ttftMs === null) ttftMs = Date.now() - start;
        chunks.push(chunk);
      }
      const buf = Buffer.concat(chunks);
      res.write(buf);
      if (upstream.status >= 400) errBody = buf.toString("utf8").slice(0, 300);
      try {
        usage = extractUsage(upModel, JSON.parse(buf.toString("utf8")));
      } catch {
        // not JSON, or no usage field -- nothing to record
      }
    } else {
      // Anthropic SSE carries usage split across message_start (input
      // tokens) and message_delta (cumulative output tokens) -- scan every
      // frame best-effort and keep the latest values seen of each.
      let buf2 = "";
      for await (const chunk of upstream.body) {
        if (ttftMs === null) ttftMs = Date.now() - start;
        res.write(chunk);
        buf2 += Buffer.from(chunk).toString("utf8");
        if (upstream.status >= 400 && errBody === undefined) errBody = buf2.slice(0, 300);
        let idx;
        while ((idx = buf2.indexOf("\n\n")) !== -1) {
          const frame = buf2.slice(0, idx);
          buf2 = buf2.slice(idx + 2);
          const line = frame.split("\n").find((l) => l.startsWith("data: "));
          if (!line) continue;
          try {
            const evt = JSON.parse(line.slice(6));
            const frameUsage = evt.usage || evt.message?.usage;
            if (frameUsage) usage = extractUsage(upModel, { usage: { ...usage?.tokens, ...frameUsage } });
          } catch {
            // not JSON -- ignore
          }
        }
      }
    }
  }
  res.end();
  if (errBody !== undefined) {
    logRequest({ ...logBase, logtype: "upstream_error", level: LEVEL.WARN, status: upstream.status, body: errBody });
  }
  // The actual end-to-end number ("how long did the caller wait") plus
  // time-to-first-byte-of-body -- distinct from ttfbMs above (headers) and
  // from the model's own self-reported ttft_ms (which measures generation
  // start, not wire-level first byte -- the two can diverge, e.g. queueing
  // on a shared cloud backend before generation even begins).
  logRequest({
    ...logBase,
    logtype: "request-stats",
    level: LEVEL.INFO,
    status: upstream.status,
    startTimeUtc: new Date(start).toISOString(),
    ttftMs,
    ttcMs: Date.now() - start,
    ...(usage || {}),
  });
}

// Sends one already-fully-resolved (rule, endpoint, body) attempt. Only
// ever throws before writing anything to `res` -- both `forward()` and the
// openai-shape path below call fetchWithTimeout before touching `res`, so a
// thrown error here always means "safe to retry or try the next model."
// Where this request's bytes go (system / tools / history / tagged sections ...), for `prefixrouter context`.
// Observability only: a failure here must never touch the request.
function noteContext(req, rule, body, upModel, correlationId) {
  try {
    recordContext({
      ts: new Date().toISOString(), correlationId, sessionId: req.headers["x-session-id"], agentGroup: req.headers["x-agent-group"], endpoint: rule.endpoint,
      model: upModel, requestedModel: body.model, simple: rule.simpleName, ...breakdownBody(body),
    });
  } catch (err) { console.error("context breakdown failed:", err.message); }
  // Opt-in (config.json "dumpLastBody": true): keep the newest full request body per agent (x-agent-group,
  // else x-session-id), to read what the segments in `prefixrouter context` actually are. Bodies hold
  // conversation content -- logs/ is gitignored.
  try {
    const key = req.headers["x-agent-group"] || req.headers["x-session-id"];
    if (key && loadConfig().dumpLastBody) {
      const dir = path.join(LOG_DIR, "last-body");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${String(key).replace(/[^\w.-]/g, "_")}.json`), JSON.stringify(body, null, 2));
    }
  } catch (err) { console.error("last-body dump failed:", err.message); }
}

async function deliverToEndpoint(req, res, rule, endpoint, body, upModel, correlationId, senderCorrelationId) {
  noteContext(req, rule, body, upModel, correlationId);
  const shape = resolveShape(endpoint);
  if (!shape) throw new Error(`Endpoint "${rule.endpoint}" has no supported shape (accepts: ${endpoint.shapes.join(", ")})`);
  if (shape === "anthropic") return forward(req, res, "/v1/messages", body, rule, endpoint, upModel, correlationId, senderCorrelationId);
  return deliverOpenAI(req, res, rule, endpoint, body, upModel, correlationId, senderCorrelationId);
}

// shape === "openai": Anthropic <-> OpenAI translation needed both ways
async function deliverOpenAI(req, res, rule, endpoint, body, upModel, correlationId, senderCorrelationId) {
  const apiKey = apiKeyFor(rule, endpoint);
  const oaBody = toOpenAIRequest(body, upModel);
  // A rule can inject extra top-level fields into the outgoing request --
  // e.g. `lmstudio-qwen/*`'s `enable_thinking: false`, letting one physical
  // backend (same target as `lmstudio/*`) be addressed as a distinct model
  // prefix with different generation behavior, no separate endpoint needed.
  if (rule.extraBody) Object.assign(oaBody, rule.extraBody);
  // Debug aid, OFF by default: PREFIXROUTER_DEBUG_LAST_REQUEST=<file> writes the last
  // outgoing OpenAI-shaped request body (prompts included) to that file, mode 0600,
  // overwritten every request. It used to be written unconditionally to a fixed,
  // world-readable path in /tmp, which leaks conversations on a shared host.
  const debugDump = process.env.PREFIXROUTER_DEBUG_LAST_REQUEST;
  if (debugDump) {
    fs.writeFileSync(debugDump, JSON.stringify(oaBody, null, 2), { mode: 0o600 });
    fs.chmodSync(debugDump, 0o600);
  }
  const headers = { "content-type": "application/json" };
  if (apiKey) headers["authorization"] = `Bearer ${apiKey}`;
  const oaBodyStr = JSON.stringify(oaBody);
  const logBase = {
    correlationId,
    "sender-correlation-id": senderCorrelationId,
    model: body.model,
    upstreamModel: upModel,
    endpoint: rule.endpoint,
    simpleName: rule.simpleName,
    agentGroup: req.headers["x-agent-group"],
    sessionId: req.headers["x-session-id"],
    ...identityLog(req),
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
    err.retryable = true; // connection-level failure -- safe to retry / chain onward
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
    logRequest({
      ...logBase,
      logtype: "request-stats",
      level: LEVEL.INFO,
      startTimeUtc: new Date(start).toISOString(),
      ttftMs: null,
      ttcMs: Date.now() - start,
      ...(usage || {}),
    });
    return;
  }

  // Ask for a final usage-bearing chunk -- most OpenAI-compatible servers
  // (lmstudio, vLLM, Ollama) only include token counts in the stream when
  // this is set; without it every streamed request would log zero usage.
  oaBody.stream_options = { include_usage: true };

  res.writeHead(upstream.status, { "content-type": "text/event-stream" });
  const translator = createStreamTranslator(body.model, `msg_${crypto.randomUUID()}`);
  const streamTransform = providerTransform?.createStreamTransform?.();
  let buf = "";
  let ttftMs = null;
  let finalUsage = null;
  for await (const chunk of upstream.body) {
    if (ttftMs === null) ttftMs = Date.now() - start;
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
      if (oaChunk.usage) finalUsage = oaChunk.usage;
      if (streamTransform) oaChunk = streamTransform.transform(oaChunk);
      const events = translator.next(oaChunk);
      for (const e of events) res.write(e);
    }
  }
  for (const e of translator.finish()) res.write(e);
  res.end();
  const usage = finalUsage ? extractUsage(upModel, { usage: finalUsage }) : null;
  logRequest({
    ...logBase,
    logtype: "request-stats",
    level: LEVEL.INFO,
    startTimeUtc: new Date(start).toISOString(),
    ttftMs,
    ttcMs: Date.now() - start,
    ...translator.stats(),
    ...(usage || {}),
  });
}

// Delivers one already-fully-resolved (rule, endpoint, body) attempt,
// gently retrying connection-level failures (RETRY_ATTEMPTS times,
// RETRY_DELAY_MS apart) before giving up, and reporting the outcome to the
// global per-model health state keyed by `body.model`. This is purely the
// reachability layer -- capability matching happens before this is called
// and never reaches it, so a capability mismatch never touches retries or
// the circuit breaker.
//
// Only errors tagged `retryable` (thrown by forward()/deliverOpenAI() right
// where the upstream fetch itself failed -- refused, DNS, timeout) count as
// "this model is unreachable." Anything else (a translation bug, a malformed
// upstream body) means the model answered but something downstream broke --
// retrying won't fix that and the breaker shouldn't punish the model for it,
// so it's rethrown immediately, same as if none of this retry/chain
// machinery existed.
// First 120 chars of an error's message -- enough to identify the failure
// without risking anything longer (a stray upstream body echoed into a
// message, say) ending up in the daily log.
function msgPreview(message) {
  return (message || "").slice(0, 120);
}

async function attemptDelivery(req, res, rule, endpoint, body, upModel, correlationId, senderCorrelationId, sessionId) {
  const model = body.model;
  const logBase = { correlationId, "sender-correlation-id": senderCorrelationId, model, upstreamModel: upModel, endpoint: rule.endpoint, simpleName: rule.simpleName, agentGroup: req.headers["x-agent-group"], sessionId: req.headers["x-session-id"], ...identityLog(req) };
  let lastErr;
  for (let attempt = 0; attempt <= health.RETRY_ATTEMPTS; attempt++) {
    try {
      await deliverToEndpoint(req, res, rule, endpoint, body, upModel, correlationId, senderCorrelationId);
      const { probeSucceeded } = health.recordSuccess(model);
      if (sessionId) cacheState.recordSend(sessionId, cacheState.cacheKey(rule.endpoint, upModel));
      if (probeSucceeded) {
        logRequest({ ...logBase, logtype: "breaker_probe_success", level: LEVEL.INFO });
      }
      return { ok: true };
    } catch (err) {
      if (!err.retryable) throw err;
      lastErr = err;
      logRequest({
        ...logBase,
        logtype: "retry_failure",
        level: LEVEL.WARN,
        attempt: attempt + 1,
        errorCode: err.code || err.name || undefined,
        message: msgPreview(err.message),
      });
      if (attempt < health.RETRY_ATTEMPTS) await health.sleep(health.RETRY_DELAY_MS);
    }
  }
  const { breakerOpened, probeFailed } = health.recordFailure(model);
  logRequest({
    ...logBase,
    logtype: "failure",
    level: LEVEL.ERROR,
    errorCode: lastErr.code || lastErr.name || undefined,
    message: msgPreview(lastErr.message),
  });
  if (breakerOpened) {
    logRequest({ ...logBase, logtype: "breaker_open", level: LEVEL.ERROR, message: msgPreview(lastErr.message) });
  }
  if (probeFailed) {
    logRequest({ ...logBase, logtype: "breaker_probe_failure", level: LEVEL.WARN, message: msgPreview(lastErr.message) });
  }
  return { ok: false, reason: lastErr.message };
}

// A model fallback chain (`chain: "a=>b=>c"` on a rule): try each full
// model string left to right. A link is skipped -- no network call, no
// retry, no breaker impact -- when its resolved endpoint can't handle this
// request's content (capability mismatch) or is presently known-down
// (circuit open). Otherwise it's attempted for real via attemptDelivery,
// which is what can mark it down for everyone else.
async function attemptChain(req, res, chain, body, config, correlationId, senderCorrelationId, sessionId) {
  const presentMimeTypes = extractContentMimeTypes(body);
  const skipped = [];
  for (const model of chain) {
    const { rule, endpoint, upModel, error } = route({ ...body, model }, config);
    if (error) { skipped.push(`${model}: ${error}`); continue; }
    const unsupported = unsupportedMimeTypes(endpoint, presentMimeTypes);
    if (unsupported.length) { skipped.push(`${model}: doesn't support content type(s): ${unsupported.join(", ")}`); continue; }
    if (!health.isAvailable(model)) { skipped.push(`${model}: circuit open (recently unreachable)`); continue; }
    const result = await attemptDelivery(req, res, rule, endpoint, { ...body, model }, upModel, correlationId, senderCorrelationId, sessionId);
    if (result.ok) return { ok: true };
    skipped.push(`${model}: ${result.reason}`);
  }
  return { ok: false, reason: skipped.join("; ") };
}

// Every model name is a potential chain: split on "=>" up front, before any
// rule matching, so each link gets matched against the normal prefix rules
// independently -- same as a directly-requested model. Distinct from (and
// composable with) a rule's own `chain` field, which lets config predefine
// a chain behind a single model name. Returns true if it handled the
// request (as a chain); false means the caller should fall through to
// normal single-model routing.
async function tryModelChain(req, res, body, config, correlationId, senderCorrelationId, sessionId) {
  if (!body.model || !body.model.includes("=>")) return false;
  const links = body.model.split("=>").map((s) => s.trim()).filter(Boolean);
  if (links.length <= 1) return false;
  const result = await attemptChain(req, res, links, body, config, correlationId, senderCorrelationId, sessionId);
  if (result.ok) return true;
  logRequest({ correlationId, "sender-correlation-id": senderCorrelationId, model: body.model, status: "routing_error", error: result.reason });
  sendError(res, 502, `No reachable model in chain "${links.join(" => ")}": ${result.reason}`, correlationId);
  return true;
}

async function handleMessages(req, res, config, correlationId, senderCorrelationId, sessionId) {
  let body = JSON.parse(await readBody(req));

  if (await tryModelChain(req, res, body, config, correlationId, senderCorrelationId, sessionId)) return;

  let { rule, endpoint, upModel, error } = route(body, config);
  if (error) {
    logRequest({ correlationId, "sender-correlation-id": senderCorrelationId, model: body.model, status: "routing_error", error });
    return sendError(res, rule ? 500 : 400, error, correlationId);
  }

  const chain = parseChain(rule);
  if (chain) {
    const result = await attemptChain(req, res, chain, body, config, correlationId, senderCorrelationId, sessionId);
    if (result.ok) return;
    logRequest({ correlationId, "sender-correlation-id": senderCorrelationId, model: body.model, status: "routing_error", error: result.reason });
    return sendError(res, 502, `No reachable model in chain "${chain.join(" => ")}": ${result.reason}`, correlationId);
  }

  // Content-capability check: does the matched endpoint's declared
  // mimeTypes allowlist (if any -- undefined means "supports everything",
  // today's default) cover what's actually in this request? An endpoint
  // that hasn't opted into mimeTypes is unaffected by any of this.
  const presentMimeTypes = extractContentMimeTypes(body);
  const unsupported = unsupportedMimeTypes(endpoint, presentMimeTypes);
  if (unsupported.length) {
    if (rule.fallback) {
      const fallbackBody = { ...body, model: rule.fallback };
      const retry = route(fallbackBody, config);
      // One hop only -- if the fallback itself can't handle the content
      // either (or doesn't resolve), forward to the originally-matched
      // endpoint as before rather than chaining or failing outright; the
      // model may still answer usefully even if it can't see the image.
      if (!retry.error && unsupportedMimeTypes(retry.endpoint, presentMimeTypes).length === 0) {
        body = fallbackBody;
        rule = retry.rule;
        endpoint = retry.endpoint;
        upModel = retry.upModel;
      }
    } else {
      logRequest({
        correlationId,
        "sender-correlation-id": senderCorrelationId,
        model: body.model,
        status: "routing_error",
        error: `unsupported content type(s): ${unsupported.join(", ")}`,
      });
      return sendError(
        res,
        400,
        `Endpoint "${rule.endpoint}" doesn't support content type(s): ${unsupported.join(", ")}. Configure a "fallback" on rule "${rule.match}" to reroute automatically.`,
        correlationId
      );
    }
  }

  const result = await attemptDelivery(req, res, rule, endpoint, body, upModel, correlationId, senderCorrelationId, sessionId);
  if (result.ok) return;
  logRequest({ correlationId, "sender-correlation-id": senderCorrelationId, model: body.model, status: "routing_error", error: result.reason });
  return sendError(res, result.reason.includes("upstream timeout") ? 504 : 502, result.reason, correlationId);
}

// Anything besides /v1/messages (embeddings, rerank, or any future API path a
// provider adds) has no translation defined -- route it and forward as-is.
async function handleGeneric(req, res, config, correlationId, senderCorrelationId, sessionId) {
  const body = JSON.parse(await readBody(req));

  if (await tryModelChain(req, res, body, config, correlationId, senderCorrelationId, sessionId)) return;

  const { rule, endpoint, upModel, error } = route(body, config);
  if (error) {
    logRequest({ correlationId, "sender-correlation-id": senderCorrelationId, model: body.model, status: "routing_error", error });
    return sendError(res, rule ? 500 : 400, error, correlationId);
  }
  // Claude Code posts /v1/messages?beta=true, which is not "/v1/messages" exactly and so lands here: the same
  // bookkeeping attemptDelivery does for the exact path (breakdown + cache send) has to happen here too, or
  // /cache-status reads "expired" for all of that traffic. The query string is kept (forward gets req.url).
  if (req.url.split("?")[0] === "/v1/messages") noteContext(req, rule, body, upModel, correlationId);
  await forward(req, res, req.url, body, rule, endpoint, upModel, correlationId, senderCorrelationId);
  if (sessionId) cacheState.recordSend(sessionId, cacheState.cacheKey(rule.endpoint, upModel));
}

// Every model this process has routed a request to since it started, plus
// its current circuit-breaker state (closed/open/half-open, failure count,
// and -- if open -- how long until a probe is let through again) -- plus
// today's failure/retry/breaker events from the daily log, for troubleshooting
// without having to go find and tail the log file directly.
function handleStatus(res) {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ models: health.listState(), todayErrors: readTodayEvents() }, null, 2));
}

// Reports whether a provider's prompt cache is expected to still be live for
// a given (session, provider model) pair -- decided by the rule's/endpoint's
// `cacheProbe` (lib/cacheProbes.js), TTL by default -- so an agent can decide whether to keep
// growing its context or truncate and rebuild. Walks the same fallback chain
// as a real request and answers for the first model that isn't circuit-open
// -- that's the model that would actually receive the next request. No ready
// model in the chain is a distinct failure (503), not a silent "expired".
async function handleCacheStatus(req, res, config, correlationId, sessionId) {
  const body = JSON.parse(await readBody(req));
  const links = String(body.model || "").split("=>").map((s) => s.trim()).filter(Boolean);
  if (!links.length || !sessionId) {
    return sendError(res, 400, `Request requires "model" in the body and an "x-session-id" header`, correlationId);
  }
  // Optional: the request the caller plans to send. Validated before anything is probed.
  let units;
  if (body.plan !== undefined) {
    try { units = planUnits(body.plan); } catch (err) { return sendError(res, 400, err.message, correlationId); }
  }
  for (const model of links) {
    const { rule, endpoint, upModel, error } = route({ model }, config);
    if (error) continue;
    if (!health.isAvailable(model)) continue;
    const key = cacheState.cacheKey(rule.endpoint, upModel);
    const lastSent = cacheState.lastSent(sessionId, key);
    const ttlMs = rule.cacheTtlMs ?? endpoint.cacheTtlMs ?? cacheState.DEFAULT_TTL_MS;
    const { probe, cache } = await checkCache({ probe: rule.cacheProbe ?? endpoint.cacheProbe, endpoint, upModel, lastSent, ttlMs });
    const answer = { model, cache, probe, ageMs: lastSent === undefined ? null : Date.now() - lastSent, ttlMs };
    if (units !== undefined) {
      let calibration = null;
      try { calibration = tokensPerUnit(rule.endpoint, upModel); } catch (err) { console.error("calibration failed:", err.message); }
      answer.plan = adviseFromPlan({
        units, cache, calibration,
        cliffTokens: rule.priceCliffTokens ?? endpoint.priceCliffTokens,
        cliffMargin: rule.cliffMargin ?? endpoint.cliffMargin,
        coldCutUnits: rule.coldCutUnits ?? endpoint.coldCutUnits,
      });
    }
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify(answer));
  }
  return sendError(res, 503, `No available model in chain "${links.join(" => ")}"`, correlationId);
}

// Named model roles: any rule whose match is an exact "role/<name>" string
// (not a wildcard) is a caller-facing alias -- callers set model:"role/cheap-worker"
// instead of a literal provider/model string, and what that alias actually
// resolves to is edited here, in config.json, in one place. GET /aliases
// answers "what does role/X mean right now" without needing config.json
// access -- see README's "Named model roles" section for the convention.
function handleAliases(res, config) {
  const aliases = {};
  for (const rule of config.rules) {
    if (!rule.match.startsWith("role/") || rule.match.endsWith("/*")) continue;
    const { rule: terminalRule, model } = resolveRoute(config.rules, rule.match);
    const endpoint = terminalRule && resolveEndpoint(config, terminalRule);
    aliases[rule.match] = {
      endpoint: terminalRule?.endpoint ?? null,
      target: endpoint?.target ?? null,
      model,
    };
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ aliases }, null, 2));
}

export function startServer(port, host) {
  const server = http.createServer(async (req, res) => {
    // Authentication gate: with auth.mode "token" every route needs a valid
    // deployment token (including GET /, /status and /aliases, which reveal
    // configuration and usage). The body is never read before this passes.
    const config0 = loadConfig();
    let mode;
    try {
      mode = authMode(config0);
    } catch (err) {
      // A broken auth setting must fail closed, not serve unauthenticated or crash.
      res.writeHead(500, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: { type: "configuration_error", message: "router authentication is misconfigured" } }));
    }
    if (mode !== "off") {
      const result = authenticate(req, config0);
      if (!result.ok) {
        const correlationId = crypto.randomUUID();
        // Log the reason and the request line; never the token itself.
        logRequest({ correlationId, logtype: "auth_failure", level: LEVEL.WARN, status: 401, reason: result.reason, authTokenId: result.tokenId, method: req.method, path: req.url?.split("?")[0], remote: req.socket.remoteAddress });
        res.writeHead(401, { "content-type": "application/json", "www-authenticate": "x-prefixrouter-token" });
        return res.end(JSON.stringify({ error: { type: "authentication_error", message: "missing or invalid deployment token", correlationId } }));
      }
      req.identity = result.identity;
    }
    if (req.method === "GET" && (req.url === "/readme" || req.url === "/")) {
      return handleReadme(res, loadConfig());
    }
    if (req.method === "GET" && req.url === "/status") {
      return handleStatus(res);
    }
    if (req.method === "GET" && req.url === "/aliases") {
      return handleAliases(res, loadConfig());
    }
    if (req.method === "POST") {
      const config = loadConfig();
      const correlationId = crypto.randomUUID();
      const senderCorrelationId = req.headers["x-correlation-id"] || undefined;
      const sessionId = req.headers["x-session-id"] || undefined;
      res.setHeader("x-request-id", correlationId); // let the caller correlate too, not just the log
      if (req.url === "/cache-status") {
        try {
          await handleCacheStatus(req, res, config, correlationId, sessionId);
        } catch (err) {
          if (!res.headersSent) res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: err.message, correlationId } }));
        }
        return;
      }
      const handler = req.url === "/v1/messages" ? handleMessages : handleGeneric;
      try {
        await handler(req, res, config, correlationId, senderCorrelationId, sessionId);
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
  // Ledger: seal finished periods (and repair a crashed tail) now, then every 30 s.
  try {
    const cfg = loadConfig();
    if (ledgerSettings(cfg)) {
      const { sealed } = recoverOnStartup(cfg);
      if (sealed.length) console.log(`ledger: sealed ${sealed.length} segment(s) left from a previous run`);
      setInterval(() => { try { sealDue(loadConfig()); } catch (err) { console.error(`ledger seal failed: ${err.message}`); } }, 30_000).unref();
    }
  } catch (err) {
    console.error(`ledger disabled: ${err.message}`);
  }
  const onListening = () => {
    const a = server.address();
    console.log(`PrefixRouter listening on http://${a.family === "IPv6" ? `[${a.address}]` : a.address}:${a.port}`);
  };
  if (host) server.listen(port, host, onListening);
  else server.listen(port, onListening);
  return server;
}
