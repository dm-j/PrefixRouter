// Ollama's OpenAI-compat endpoint puts qwen3 thinking-model output in a
// non-standard `reasoning` field (message.reasoning / delta.reasoning), and
// for this class of model (FastContext) that field also contains the raw
// `{"name":..., "arguments":...}` tool-call text instead of a real
// `tool_calls` array -- Ollama's own tool-call parser doesn't scan
// `reasoning`. Extract tool calls out of it and synthesize a proper OpenAI
// `tool_calls` array so the generic OpenAI->Anthropic translator turns them
// into real tool_use blocks the calling agent can execute.
//
// ponytail: regex-based extraction, arguments assumed flat (no nested
// objects) -- true for GLOB/GREP/READ-style schemas. Revisit if a target
// tool schema needs nested argument objects.

const TOOL_CALL_RE = /\{"name":\s*"([A-Za-z_][A-Za-z0-9_]*)",\s*"arguments":\s*(\{.*?\})\}/gs;

function extractToolCalls(text) {
  const calls = [];
  let m;
  TOOL_CALL_RE.lastIndex = 0;
  while ((m = TOOL_CALL_RE.exec(text))) {
    calls.push({
      id: `call_${calls.length}_${Math.random().toString(36).slice(2, 8)}`,
      type: "function",
      function: { name: m[1], arguments: m[2] },
    });
  }
  return calls;
}

export function responseTransform(oaJson) {
  for (const choice of oaJson.choices || []) {
    const raw = choice.message?.reasoning;
    if (!raw) continue;
    const calls = extractToolCalls(raw);
    if (calls.length) {
      choice.message.tool_calls = calls;
      choice.message.content = null;
      choice.finish_reason = "tool_calls";
    } else if (!choice.message.content) {
      choice.message.content = raw;
    }
  }
  return oaJson;
}

// Streaming: reasoning arrives incrementally and mid-stream text isn't valid
// JSON yet, so buffer it all and only emit synthesized delta(s) on the
// chunk that carries finish_reason.
export function createStreamTransform() {
  let buffered = "";
  return {
    transform(chunk) {
      for (const choice of chunk.choices || []) {
        if (choice.delta?.reasoning) buffered += choice.delta.reasoning;
        if (!choice.finish_reason) {
          // Suppress mid-stream reasoning deltas -- nothing valid to show yet.
          if (choice.delta) delete choice.delta.reasoning;
          continue;
        }
        const calls = extractToolCalls(buffered);
        if (calls.length) {
          choice.delta.tool_calls = calls.map((c, index) => ({ index, ...c }));
          choice.finish_reason = "tool_calls";
        } else if (buffered && !choice.delta.content) {
          choice.delta.content = buffered;
        }
      }
      return chunk;
    },
  };
}
