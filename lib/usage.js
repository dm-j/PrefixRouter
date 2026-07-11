// Normalizes token/cost usage across providers so the request log can carry
// a consistent `tokens`/`costUsd` shape regardless of which upstream answered.
// Anthropic-shaped responses (native, or OpenAI translated via toAnthropicResponse
// in translate.js) carry usage.input_tokens/output_tokens/cache_*_input_tokens;
// this is the only shape callers in server.js ever pass in, but the OpenAI
// key names are also recognized in case a provider transform ever returns a
// raw OpenAI body instead. A provider that already computed its own dollar
// cost (usage.cost_usd, usage.total_cost_usd, or a top-level total_cost_usd)
// wins over our own price-table calculation.
const PRICING_USD_PER_MTOK = {
  "claude-fable-5": { input: 10.0, output: 50.0 },
  "claude-mythos-5": { input: 10.0, output: 50.0 },
  "claude-opus-4-8": { input: 5.0, output: 25.0 },
  "claude-opus-4-7": { input: 5.0, output: 25.0 },
  "claude-opus-4-6": { input: 5.0, output: 25.0 },
  "claude-sonnet-5": { input: 3.0, output: 15.0 },
  "claude-sonnet-4-6": { input: 3.0, output: 15.0 },
  "claude-haiku-4-5": { input: 1.0, output: 5.0 },
  "claude-haiku-4-5-20251001": { input: 1.0, output: 5.0 },
};

function extractTokens(usage) {
  if (!usage) return null;
  const inputTokens = usage.input_tokens ?? usage.prompt_tokens ?? null;
  const outputTokens = usage.output_tokens ?? usage.completion_tokens ?? null;
  const cacheCreationInputTokens = usage.cache_creation_input_tokens ?? null;
  const cacheReadInputTokens = usage.cache_read_input_tokens ?? null;

  const tokens = {};
  if (inputTokens != null) tokens.inputTokens = inputTokens;
  if (outputTokens != null) tokens.outputTokens = outputTokens;
  if (cacheCreationInputTokens != null) tokens.cacheCreationInputTokens = cacheCreationInputTokens;
  if (cacheReadInputTokens != null) tokens.cacheReadInputTokens = cacheReadInputTokens;
  return Object.keys(tokens).length ? tokens : null;
}

function providedCostUsd(body, usage) {
  return body?.total_cost_usd ?? usage?.cost_usd ?? usage?.total_cost_usd ?? null;
}

// ponytail: price table covers only the Claude models this router knows about
// today; anything else (Ollama, unrecognized IDs) gets tokens with no costUsd
// rather than a guessed price. Add a row here when routing a new paid model.
function computeCostUsd(model, tokens) {
  const price = PRICING_USD_PER_MTOK[model];
  if (!price || !tokens) return null;
  const input = tokens.inputTokens || 0;
  const output = tokens.outputTokens || 0;
  return (input / 1_000_000) * price.input + (output / 1_000_000) * price.output;
}

// Returns { tokens, costUsd } (only the keys that exist), or null if the
// response body carried no usage/cost information at all.
export function extractUsage(model, body) {
  const usage = body?.usage;
  const tokens = extractTokens(usage);
  const directCostUsd = providedCostUsd(body, usage);

  if (!tokens && directCostUsd == null) return null;

  const costUsd = directCostUsd ?? computeCostUsd(model, tokens);
  const result = {};
  if (tokens) result.tokens = tokens;
  if (costUsd != null) result.costUsd = Math.round(costUsd * 1e8) / 1e8;
  return Object.keys(result).length ? result : null;
}
