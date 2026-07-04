// Picks the rule whose match pattern is the longest literal prefix of `model`.
// Patterns are either exact ("foo/bar") or prefix wildcards ("foo/*").
export function findRule(rules, model) {
  let best = null;
  let bestLen = -1;
  for (const rule of rules) {
    const pattern = rule.match;
    let literal, isWildcard;
    if (pattern.endsWith("/*")) {
      literal = pattern.slice(0, -1); // keep trailing "/"
      isWildcard = true;
    } else {
      literal = pattern;
      isWildcard = false;
    }
    const matches = isWildcard ? model.startsWith(literal) : model === literal;
    if (matches && literal.length > bestLen) {
      best = rule;
      bestLen = literal.length;
    }
  }
  return best;
}

export function upstreamModel(rule, model) {
  if (rule.rewriteModel) return rule.rewriteModel;
  if (rule.stripPrefix) {
    const literal = rule.match.endsWith("/*") ? rule.match.slice(0, -1) : rule.match;
    return model.startsWith(literal) ? model.slice(literal.length) : model;
  }
  return model;
}
