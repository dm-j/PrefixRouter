// Optional `activeWindow` field gates a rule to specific UTC hours/days, e.g.
// { "days": [1,2,3,4,5], "startUtc": 12, "endUtc": 18 } for weekday peak hours.
// A rule outside its window is skipped, falling through to the next matching
// rule in config order — so list the time-gated rule first, with an
// unconditional rule of the same match pattern after it as the default.
function isActive(rule, now = new Date()) {
  const w = rule.activeWindow;
  if (!w) return true;
  if (w.days && !w.days.includes(now.getUTCDay())) return false;
  const hour = now.getUTCHours();
  if (w.startUtc <= w.endUtc) return hour >= w.startUtc && hour < w.endUtc;
  return hour >= w.startUtc || hour < w.endUtc; // wraps past midnight UTC
}

// Picks the first rule (in config order) whose match pattern matches `model`
// and whose activeWindow (if any) contains the current time.
// Patterns are either exact ("foo/bar") or prefix wildcards ("foo/*").
// Earlier rules take priority; put more specific rules before broader ones.
export function findRule(rules, model, now = new Date()) {
  for (const rule of rules) {
    const pattern = rule.match;
    const isWildcard = pattern.endsWith("/*");
    const literal = isWildcard ? pattern.slice(0, -1) : pattern; // keep trailing "/"
    const matches = pattern === "*" || (isWildcard ? model.startsWith(literal) : model === literal);
    if (matches && isActive(rule, now)) return rule;
  }
  return null;
}

// A rule's "chain" field is a list of full model strings joined by "=>",
// tried left to right (e.g. "fireworks/x=>ollama/y"). Distinct from
// `fallback`: `fallback` reroutes once, only on a content-capability
// mismatch; `chain` is about upstream reachability, tried whenever a link
// is/becomes unavailable, and can hold any number of links.
export function parseChain(rule) {
  if (!rule.chain) return null;
  const links = rule.chain.split("=>").map((s) => s.trim()).filter(Boolean);
  return links.length ? links : null;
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

// Resolves a model name to its terminal rule + upstream model string,
// re-running the match against the result whenever a hop (rewriteModel or
// replacePrefix) produces a string that itself matches another rule -- so an
// alias (e.g. a "role/*" rule) can point at another alias instead of only a
// literal provider/model. Stops as soon as the current string no longer
// matches any rule, or matches the same rule it just resolved via (a
// stripPrefix/pass-through rule is terminal by construction: its output
// never matches its own "prefix/*" pattern again). `maxHops` guards a
// misconfigured cycle (A -> B -> A) -- on hitting it, returns the last state
// reached rather than throwing, same as any other terminal case.
export function resolveRoute(rules, model, now = new Date(), maxHops = 8) {
  let currentModel = model;
  let rule = findRule(rules, currentModel, now);
  if (!rule) return { rule: null, model: currentModel };
  for (let i = 0; i < maxHops; i++) {
    const next = upstreamModel(rule, currentModel);
    if (next === currentModel) break; // this rule passes the model through unchanged -- terminal
    const nextRule = findRule(rules, next, now);
    // Keep following only if `next` itself resolves to a rule that does
    // something. Otherwise `next` is just a literal upstream model id that
    // happens to fall through to a broad/catch-all rule (e.g. "*") -- that's
    // not a real alias hop, so stop here and keep the rule that produced it.
    if (!nextRule || upstreamModel(nextRule, next) === next) {
      currentModel = next;
      break;
    }
    currentModel = next;
    rule = nextRule;
  }
  return { rule, model: currentModel };
}
