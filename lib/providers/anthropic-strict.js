// Real Anthropic API rejects fields recent Claude Code CLI versions send by
// default but that require an opt-in beta header we don't set (e.g.
// `context_management`, part of the context-editing beta). Strip anything
// Anthropic doesn't accept unless/until we deliberately opt into the beta.
const STRIP_FIELDS = ["context_management"];

export function requestTransform(body) {
  for (const field of STRIP_FIELDS) delete body[field];
  return body;
}
