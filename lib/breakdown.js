// Where do the bytes of a request go? Splits an Anthropic /v1/messages body into named segments
// (system, tools, user/assistant text, tool calls and results, thinking, images, plus whatever
// XML-tagged sections callers put in user text, e.g. <briefing>) and reports each as a size
// estimate in "units" = ceil(bytes / 4). Tokens aren't comparable across models, so this is a
// ballpark that is the same everywhere; compare it with real token counts per model from usage.db.
//
// Bytes are raw UTF-8 text (JSON for structured parts). "structure" is whatever is left of the
// serialized body (keys, quotes, escaping, tool_choice, metadata, ...), so segments + structure
// cover the whole request. Each segment is rounded up on its own, so unit sums can exceed the total.

// Top-level tags worth their own bucket when they appear in user text. NanoClaw's container
// formatter writes the first seven; Claude Code writes <system-reminder>. ponytail: a constant
// (breakdownBody takes a `tags` option) -- make it config.json-driven if it ever needs tuning.
export const DEFAULT_TAGS = ["briefing", "recent-turns", "context", "message", "task", "webhook", "system_response", "system-reminder"];

const bytes = (s) => Buffer.byteLength(s, "utf8");
const units = (n) => Math.ceil(n / 4);
const json = (v) => JSON.stringify(v) ?? "";

function tagSplitter(tags) {
  const names = tags.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  return names ? new RegExp(`<(${names})(?:\\s[^>]*)?(?:/>|>[\\s\\S]*?</\\1>)`, "g") : null;
}

export function breakdownBody(body, { tags = DEFAULT_TAGS } = {}) {
  const seg = {};
  const add = (name, n) => { if (n > 0) seg[name] = (seg[name] ?? 0) + n; };
  const re = tagSplitter(tags);

  const userText = (text) => {
    if (!re) return add("user_text", bytes(text));
    let rest = bytes(text);
    for (const m of text.matchAll(re)) { const n = bytes(m[0]); add(`tag:${m[1]}`, n); rest -= n; }
    add("user_text", rest);
  };
  const resultBytes = (c) => (typeof c === "string" ? bytes(c) : Array.isArray(c) ? c.reduce((s, b) => s + (b.type === "text" ? bytes(b.text ?? "") : bytes(json(b))), 0) : bytes(json(c)));

  if (typeof body.system === "string") add("system", bytes(body.system));
  else if (Array.isArray(body.system)) for (const b of body.system) add("system", bytes(b.text ?? json(b)));
  if (body.tools) add("tools", bytes(json(body.tools)));

  const messages = Array.isArray(body.messages) ? body.messages : [];
  for (const m of messages) {
    const user = m.role === "user";
    const blocks = typeof m.content === "string" ? [{ type: "text", text: m.content }] : Array.isArray(m.content) ? m.content : [];
    for (const b of blocks) {
      switch (b.type) {
        case "text": user ? userText(b.text ?? "") : add("assistant_text", bytes(b.text ?? "")); break;
        case "thinking": add("thinking", bytes(b.thinking ?? "")); break;
        case "redacted_thinking": add("thinking", bytes(b.data ?? "")); break;
        case "tool_use": add("tool_use", bytes(b.name ?? "") + bytes(json(b.input ?? {}))); break;
        case "tool_result": add("tool_result", resultBytes(b.content ?? "")); break;
        case "image": case "document": add(b.type, bytes(b.source?.data ?? json(b.source ?? {}))); break;
        default: add("other_blocks", bytes(json(b)));
      }
    }
  }

  const totalBytes = bytes(json(body));
  add("structure", Math.max(0, totalBytes - Object.values(seg).reduce((s, n) => s + n, 0)));
  return {
    messageCount: messages.length,
    totalBytes,
    totalUnits: units(totalBytes),
    segments: Object.fromEntries(Object.entries(seg).map(([k, n]) => [k, units(n)])),
  };
}
