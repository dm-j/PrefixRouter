// Picks the first rule (in config order) whose match pattern matches `model`.
// Patterns are either exact ("foo/bar") or prefix wildcards ("foo/*").
// Earlier rules take priority; put more specific rules before broader ones.
export function findRule(rules, model) {
  for (const rule of rules) {
    const pattern = rule.match;
    if (pattern === "*") return rule;
    const isWildcard = pattern.endsWith("/*");
    const literal = isWildcard ? pattern.slice(0, -1) : pattern; // keep trailing "/"
    const matches = isWildcard ? model.startsWith(literal) : model === literal;
    if (matches) return rule;
  }
  return null;
}

// Looks up the endpoint a rule points at.
export function resolveEndpoint(config, rule) {
  return config.endpoints?.[rule.endpoint] || null;
}

// Incoming requests are always Anthropic-shaped. If the endpoint accepts that
// shape natively, forward as-is; otherwise fall back to "openai" if supported.
// Returns null if the endpoint accepts neither.
export function resolveShape(endpoint) {
  if (endpoint.shapes.includes("anthropic")) return "anthropic";
  if (endpoint.shapes.includes("openai")) return "openai";
  return null;
}

// Four mutually exclusive ways a rule can shape the model name sent upstream:
// - rewriteModel: replace the whole string outright
// - replacePrefix: swap the matched prefix for a different string, keep the rest
// - stripPrefix: drop the matched prefix, keep the rest
// - (none of the above): pass the model through unchanged
export function upstreamModel(rule, model) {
  if (rule.rewriteModel) return rule.rewriteModel;

  const literal = rule.match.endsWith("/*") ? rule.match.slice(0, -1) : rule.match;
  if (!model.startsWith(literal)) return model;

  if (rule.replacePrefix !== undefined) return rule.replacePrefix + model.slice(literal.length);
  if (rule.stripPrefix) return model.slice(literal.length);
  return model;
}
