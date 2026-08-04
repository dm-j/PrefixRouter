// Content-capability checks: does the resolved endpoint's declared
// `mimeTypes` allowlist cover the content types actually present in an
// Anthropic-shaped request body? An endpoint with no `mimeTypes` field
// supports everything (today's default behavior, unchanged) — this is
// opt-in per endpoint.

// Same wildcard convention findRule (match.js) uses for model prefixes,
// applied here to mime strings instead ("image/*", exact "image/png").
// Kept as its own tiny copy rather than shared with match.js: that one
// matches rule patterns against model names, this one matches an allowlist
// against mime types -- same shape, different domain, not worth coupling.
export function isMimeSupported(mimeTypes, mime) {
  if (!mimeTypes) return true; // no allowlist declared -- everything supported
  for (const pattern of mimeTypes) {
    if (pattern.endsWith("/*")) {
      if (mime.startsWith(pattern.slice(0, -1))) return true;
    } else if (mime === pattern) {
      return true;
    }
  }
  return false;
}

// Walks an Anthropic-shaped request body for every content block carrying a
// `source.media_type` -- inline `image`/`document` blocks in a message, and
// the same nested one level into a `tool_result.content` array (the shape a
// Read-tool result on an image takes: a user message whose content is
// `[{type:"tool_result", content:[{type:"image", source:{media_type,...}}]}]`).
// Plain-string message content can't carry a mime type by construction.
export function extractContentMimeTypes(body) {
  const mimeTypes = new Set();

  function collectFromBlocks(blocks) {
    if (!Array.isArray(blocks)) return;
    for (const block of blocks) {
      if (block?.source?.media_type) mimeTypes.add(block.source.media_type);
      if (block?.type === "tool_result") collectFromBlocks(block.content);
    }
  }

  collectFromBlocks(Array.isArray(body.system) ? body.system : undefined);
  for (const msg of body.messages || []) {
    collectFromBlocks(Array.isArray(msg.content) ? msg.content : undefined);
  }

  return mimeTypes;
}

// The subset of `mimeTypesPresent` the endpoint's allowlist doesn't cover.
// Empty array means fully supported (including the "no allowlist" case).
export function unsupportedMimeTypes(endpoint, mimeTypesPresent) {
  return [...mimeTypesPresent].filter((mime) => !isMimeSupported(endpoint.mimeTypes, mime));
}
