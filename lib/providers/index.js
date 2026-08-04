// Per-endpoint quirks. An endpoint with no entry here is a no-op.
import * as ollama from "./ollama.js";
import * as anthropicStrict from "./anthropic-strict.js";

const REGISTRY = { ollama, anthropicStrict };

export function getProviderTransform(name) {
  return name ? REGISTRY[name] : undefined;
}
