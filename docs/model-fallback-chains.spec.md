# skill: implement_model_fallback_chains

## goal

PrefixRouter rules can name an ordered chain of models instead of one. When
the first model in a chain is currently unreachable, the router routes to
the next one — without probing the dead model again on every request. State
about which models are down is shared globally across all requests and
callers, not rediscovered per-call.

## deliverable

Working code in this repo (`lib/`, `config.default.json`, README) plus
whatever tests this project already uses (`test.js`). A short note in the
README describing the chain syntax and behavior, in the same style as the
existing "Content capability + fallback routing" section.

## context

- Rules currently look like `{ "match": "...", "endpoint": "...", ... }`
  with an optional `fallback` field — a full model string reroute that
  fires only on a content-capability mismatch (`mimeTypes`), and re-enters
  the routing pipeline once.
- Rules are matched top-to-bottom, first match wins, against `lib/match.js`.
- Each rule resolves to one `endpoint` (target URL, shapes, credentials).
- The user's example: `fireworks/gpt-oss-20b=>ollama/gemma4:31b-cloud`,
  split on the `=>` digraph, tried left to right.
- The user's stated intent for "unreachable": gentle retry first, escalating
  to a circuit breaker, then bounded exponential backoff with random
  jitter/offset. Read this as a sequence (retry a little → if it keeps
  failing, stop trying so often → back off with growing, jittered delay
  before trying again), not as three independent mechanisms operating at
  once.

## requirements

- A rule may specify a chain of models to try in order, using the `=>`
  digraph as the separator, in addition to (not replacing) the existing
  single-model + `fallback` mechanism. Decide whether the chain syntax
  lives in `match`, in a new field, or reuses/extends `fallback` — pick
  whichever keeps the existing content-capability fallback behavior intact
  and undiminished; both mechanisms must be able to coexist without one
  silently shadowing the other.
- Each chain link, after selection, goes through the same
  match/rewrite/translate pipeline a directly-requested model string would
  (consistent with how `fallback` already re-enters the pipeline today).
- The router maintains state per model (or per chain link) recording
  whether it is currently considered reachable, independent of any single
  request or caller. A request that finds link 1 down must skip straight to
  link 2 without re-attempting link 1 itself; a *later, unrelated* request
  consults the same shared state rather than re-discovering link 1 is down
  from scratch.
- Recovery is possible: a model marked unreachable must be able to become
  reachable again in the router's state without a process restart or config
  reload, on a schedule consistent with the retry/circuit-breaker/backoff
  behavior described above.
- Backoff delays include random jitter, not a fixed exponential curve, and
  are bounded (a maximum delay ceiling), not unbounded exponential growth.
- If every link in a chain is currently unreachable, the router must fail
  the request in a way a caller can act on — not hang, not silently return
  a different model's response, not crash the process.
- Existing single-model rules (no chain) and existing `fallback` (content
  mismatch) behavior must continue to work exactly as documented today.

## constraints

- Do not remove or change the meaning of the existing `fallback` field's
  content-capability behavior.
- Do not persist per-model reachability state to disk unless a competing
  requirement forces it (e.g. state surviving a process restart) — prefer
  in-memory unless you find a reason in this codebase to do otherwise.
- Do not add a new runtime dependency for retry/backoff/circuit-breaking;
  the project currently declares none (`npm install` "no dependencies
  today"). Write it directly or state clearly if you believe an exception
  is warranted.

## preferences

- Keep the chain syntax legible in the same terse, config-file style as
  the rest of `config.default.json`.
- Prefer extending existing modules (`lib/match.js`, `lib/config.js`) over
  introducing new files, unless the retry/circuit-breaker state clearly
  wants its own module for testability.

## uncertainty

Resolve these through judgment, but surface the choice made (in the README
note or a code comment) rather than deciding silently:

- What exactly counts as "unreachable" — a connection-level failure only
  (DNS, refused, timeout), or does a non-2xx response from the upstream
  (e.g. 500, 429) also count toward the circuit breaker? These likely
  warrant different handling (a 429 is not the same signal as a dead host).
- What are the actual thresholds — how many gentle retries, at what
  spacing, before the breaker opens; how long the breaker stays open before
  probing again (half-open behavior); the backoff ceiling and jitter range.
  No values are specified by the user; pick reasonable defaults and make
  them visible/configurable rather than hardcoding magic numbers invisibly.
- Does per-model state reset on a config reload / process restart, or is
  it expected to be independent of config lifecycle?
- Chain length: is there a practical max, or is any number of `=>`-joined
  links valid?
- Does a mid-chain success get recorded as "this model is reachable again"
  for models earlier in other chains, or is state strictly per-model
  regardless of which chain referenced it? (Likely per-model, since state
  is global — but confirm this doesn't conflict with any per-rule
  assumption elsewhere in the codebase.)

## escalation

If a requirement above turns out to conflict with how `lib/match.js` or
`lib/config.js` currently work in a way that can't be resolved without a
larger refactor, stop and report: what's blocking, what you'd need to
change more broadly, and what you completed in the meantime rather than
forcing an inconsistent partial implementation.
