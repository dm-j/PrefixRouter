// Picks the first rule (in config order) whose match pattern matches `model`.
// Patterns are either exact ("foo/bar") or prefix wildcards ("foo/*").
// Earlier rules take priority; put more specific rules before broader ones.
export function findRule(rules, model) {
  for (const rule of rules) {
    const pattern = rule.match;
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

export function upstreamModel(rule, model) {
  if (rule.rewriteModel) return rule.rewriteModel;
  if (rule.stripPrefix) {
    const literal = rule.match.endsWith("/*") ? rule.match.slice(0, -1) : rule.match;
    return model.startsWith(literal) ? model.slice(literal.length) : model;
  }
  return model;
}
