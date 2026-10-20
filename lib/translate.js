// Anthropic Messages API <-> OpenAI Chat Completions API, bidirectional.
// ponytail: covers text + tool_use/tool_result, one tool call per turn is the
// common agent-loop case. Multiple simultaneous tool calls in one assistant
// turn are supported on request side but streaming assumes tool_calls arrive
// with stable `index`; a new `id` on a seen index is treated as a new call.

// Anthropic `image` content block -> OpenAI's `image_url` content part.
// Vision-capable OpenAI-compatible servers (incl. Ollama) accept a data URI
// here the same as a real URL.
function toImageUrlPart(block) {
  const src = block.source || {};
  const url = src.type === "url" ? src.url : `data:${src.media_type};base64,${src.data}`;
  return { type: "image_url", image_url: { url } };
}

export function toOpenAIRequest(body, upstreamModel) {
  const messages = [];
  // Anthropic's Messages API only allows "user"/"assistant" in `messages`,
  // but some callers (the Claude Agent SDK included) slip extra system-role
  // turns in there anyway. Chat-template-driven servers (e.g. lmstudio's
  // qwen3.8-27b) reject any system message that isn't first, so every
  // system-role entry -- top-level `system` plus any found in `messages` --
  // gets collected and merged into one leading system message instead of
  // being forwarded in its original position.
  const systemParts = [];
  if (body.system) {
    systemParts.push(Array.isArray(body.system) ? body.system.map((b) => b.text).join("\n") : body.system);
  }

  for (const msg of body.messages || []) {
    if (msg.role === "system") {
      systemParts.push(typeof msg.content === "string" ? msg.content : msg.content.map((b) => b.text || "").join("\n"));
      continue;
    }
    if (typeof msg.content === "string") {
      messages.push({ role: msg.role, content: msg.content });
      continue;
    }
    if (msg.role === "user") {
      const toolResults = msg.content.filter((b) => b.type === "tool_result");
      const textParts = msg.content.filter((b) => b.type === "text");
      const imageParts = msg.content.filter((b) => b.type === "image");
      // OpenAI's `tool` role only accepts string content -- an image inside
      // a tool_result (e.g. a Read-tool result on an image file) can't ride
      // in the tool message itself. Send the tool message as before (text
      // only, or a placeholder if the result was only an image), then
      // immediately follow it with a synthetic user message carrying the
      // image(s) as real vision content -- the model still sees the image,
      // just as a follow-up turn rather than literally "the tool result."
      for (const tr of toolResults) {
        const trBlocks = Array.isArray(tr.content) ? tr.content : [{ type: "text", text: tr.content }];
        const trText = trBlocks
          .filter((c) => c.type === "text")
          .map((c) => c.text || "")
          .join("\n");
        const trImages = trBlocks.filter((c) => c.type === "image");
        messages.push({
          role: "tool",
          tool_call_id: tr.tool_use_id,
          content: trText || (trImages.length ? "(image attached in the next message)" : ""),
        });
        if (trImages.length) {
          messages.push({ role: "user", content: trImages.map(toImageUrlPart) });
        }
      }
      if (textParts.length || imageParts.length) {
        // Plain string when it's pure text (no images) -- matches prior
        // behavior exactly for the common case; only build a content-parts
        // array when there's actually an image to carry.
        const content = imageParts.length
          ? [
              ...(textParts.length ? [{ type: "text", text: textParts.map((b) => b.text).join("\n") }] : []),
              ...imageParts.map(toImageUrlPart),
            ]
          : textParts.map((b) => b.text).join("\n");
        messages.push({ role: "user", content });
      }
      continue;
    }
    if (msg.role === "assistant") {
      const textParts = msg.content.filter((b) => b.type === "text");
      const toolUses = msg.content.filter((b) => b.type === "tool_use");
      const m = { role: "assistant", content: textParts.map((b) => b.text).join("\n") || null };
      if (toolUses.length) {
        m.tool_calls = toolUses.map((tu) => ({
          id: tu.id,
          type: "function",
          function: { name: tu.name, arguments: JSON.stringify(tu.input || {}) },
        }));
      }
      messages.push(m);
    }
  }

  if (systemParts.length) messages.unshift({ role: "system", content: systemParts.join("\n") });

  const out = {
    model: upstreamModel,
    messages,
    stream: !!body.stream,
  };
  if (body.max_tokens) out.max_tokens = body.max_tokens;
  if (body.temperature !== undefined) out.temperature = body.temperature;
  if (body.tools) {
    out.tools = body.tools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.input_schema },
    }));
  }
  if (body.tool_choice) {
    out.tool_choice =
      body.tool_choice.type === "auto"
        ? "auto"
        : body.tool_choice.type === "any"
        ? "required"
        : { type: "function", function: { name: body.tool_choice.name } };
  }
  return out;
}

const STOP_REASON = { stop: "end_turn", length: "max_tokens", tool_calls: "tool_use", content_filter: "end_turn" };

export function toAnthropicResponse(oa, anthropicModel) {
  const choice = oa.choices[0];
  const content = [];
  // Reasoning models (e.g. qwen3.8-27b) emit chain-of-thought separately from
  // the final answer via `reasoning_content` -- surface it as a leading
  // Anthropic `thinking` block rather than dropping it silently.
  if (choice.message.reasoning_content) {
    content.push({ type: "thinking", thinking: choice.message.reasoning_content, signature: "" });
  }
  if (choice.message.content) {
    content.push({ type: "text", text: choice.message.content });
  }
  for (const tc of choice.message.tool_calls || []) {
    content.push({
      type: "tool_use",
      id: tc.id,
      name: tc.function.name,
      input: safeParse(tc.function.arguments),
    });
  }
  return {
    id: oa.id,
    type: "message",
    role: "assistant",
    model: anthropicModel,
    content,
    stop_reason: STOP_REASON[choice.finish_reason] || "end_turn",
    stop_sequence: null,
    usage: {
      input_tokens: oa.usage?.prompt_tokens ?? 0,
      output_tokens: oa.usage?.completion_tokens ?? 0,
    },
  };
}

function safeParse(s) {
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
}

// Streaming: turns a sequence of OpenAI SSE `data:` JSON objects into
// Anthropic SSE events. Call next(chunk) per chunk, then finish().
export function createStreamTranslator(anthropicModel, messageId) {
  let started = false;
  let textBlockOpen = false;
  const toolBlocks = new Map(); // index -> { id, name, blockIndex, argsBuffer }
  let nextBlockIndex = 0;
  let finishReason = null;
  const events = [];
  // Char counts, not tokens (no local tokenizer here) -- good enough to see
  // the reasoning/answer split at a glance without adding a dependency.
  let reasoningChars = 0;
  let textChars = 0;

  function emit(event, data) {
    events.push(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  function ensureStarted() {
    if (started) return;
    started = true;
    emit("message_start", {
      type: "message_start",
      message: {
        id: messageId,
        type: "message",
        role: "assistant",
        model: anthropicModel,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
  }

  function next(oaChunk) {
    events.length = 0;
    ensureStarted();
    const choice = oaChunk.choices?.[0];
    if (!choice) return events.slice();
    const delta = choice.delta || {};

    if (delta.reasoning_content) {
      reasoningChars += delta.reasoning_content.length;
      let tb = toolBlocks.get("__thinking__");
      if (!tb) {
        tb = { blockIndex: nextBlockIndex++ };
        toolBlocks.set("__thinking__", tb);
        emit("content_block_start", {
          type: "content_block_start",
          index: tb.blockIndex,
          content_block: { type: "thinking", thinking: "" },
        });
      }
      emit("content_block_delta", {
        type: "content_block_delta",
        index: tb.blockIndex,
        delta: { type: "thinking_delta", thinking: delta.reasoning_content },
      });
    }

    if (delta.content) {
      textChars += delta.content.length;
      if (!textBlockOpen) {
        textBlockOpen = true;
        emit("content_block_start", {
          type: "content_block_start",
          index: nextBlockIndex,
          content_block: { type: "text", text: "" },
        });
        toolBlocks.set("__text__", { blockIndex: nextBlockIndex });
        nextBlockIndex++;
      }
      emit("content_block_delta", {
        type: "content_block_delta",
        index: toolBlocks.get("__text__").blockIndex,
        delta: { type: "text_delta", text: delta.content },
      });
    }

    for (const tc of delta.tool_calls || []) {
      let tb = toolBlocks.get(tc.index);
      // Ollama's MiniMax sends parallel calls all at index 0, each with its own id: a new id is a new call.
      if (tb && tc.id && tc.id !== tb.id) {
        toolBlocks.set(`closed-${tb.blockIndex}`, tb); // keep it so finish() still stops the block
        toolBlocks.delete(tc.index);
        tb = undefined;
      }
      if (!tb) {
        tb = { id: tc.id, name: tc.function?.name, blockIndex: nextBlockIndex++ };
        toolBlocks.set(tc.index, tb);
        emit("content_block_start", {
          type: "content_block_start",
          index: tb.blockIndex,
          content_block: { type: "tool_use", id: tb.id, name: tb.name, input: {} },
        });
      }
      if (tc.function?.arguments) {
        emit("content_block_delta", {
          type: "content_block_delta",
          index: tb.blockIndex,
          delta: { type: "input_json_delta", partial_json: tc.function.arguments },
        });
      }
    }

    if (choice.finish_reason) finishReason = choice.finish_reason;
    return events.slice();
  }

  function finish() {
    events.length = 0;
    for (const [key, tb] of toolBlocks) {
      emit("content_block_stop", { type: "content_block_stop", index: tb.blockIndex });
    }
    emit("message_delta", {
      type: "message_delta",
      delta: { stop_reason: STOP_REASON[finishReason] || "end_turn", stop_sequence: null },
      usage: { output_tokens: 0 },
    });
    emit("message_stop", { type: "message_stop" });
    return events.slice();
  }

  // Char counts (not tokens) of reasoning vs. final-answer content seen so
  // far -- for logging the reasoning/answer split on a streamed response.
  function stats() {
    return { reasoningChars, textChars };
  }

  return { next, finish, stats };
}
