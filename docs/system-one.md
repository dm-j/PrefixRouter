# System One decisions through PrefixRouter (design note, 2026-11-19; nothing built)

Status: design only. Written from the model's public page and a read of the router code at a785ee7. Every claim about the
provider is the provider's own; the "to verify" list at the end is what has not been tried.

## What a System One model is

A decision model: it is given a *state* (text, JSON, optionally images) and a list of typed *questions*, and it answers each
question with probabilities over declared options. It does not write text. The format the providers have converged on, as served
by Ollama at `POST /v1/systemone` (first model: Cloudflare's Clef, `clef` / `clef:27b` local, `clef:cloud` hosted):

```
request   { "model": "...", "state": <string | JSON>, "images": [<base64>...]?, "questions": { "<name>": {type, instructions, criteria?}, ... } }
question  choice   criteria: {option: description|null}   2..26 options locally
          noul     criteria?: {"true": "...", "false": "..."}   answer = probability the statement is true
          score    criteria: [level 0 description, level 1, ...]   2..10 levels, lowest first
response  { "model", "answers": { "<name>": {type, choice|noul|score, probabilities, confidence?} }, "usage": {input_tokens, output_tokens} }
```

* One call carries 1 to 64 questions over one state. This is the batching: the state is paid for once.
* `confidence` says how concentrated the probabilities are. It is not the chance the answer is right.
* Ties resolve to the first option, so callers put the preferred (safe) option first.
* Limits quoted by the provider for the hosted model: 64K tokens of input (longer is rejected, not truncated), up to 4 images.
  Local defaults differ (the page also shows `num_ctx` 16384); a caller must not assume the larger figure.

## Decision: no new "shape"; the router stays transparent

The router's existing "shape" is the format an *endpoint* speaks upstream (`anthropic` or `openai`, `lib/config.js`). The System
One format is native to the provider, so there is nothing to translate. The router's generic handler (`handleGeneric` in
`server.js`) already routes any path other than `/v1/messages` on the request's `model` and forwards the body unchanged except
for `model`, to the same path on the endpoint. So the expected arrangement is configuration only:

* an endpoint whose `target` is the Ollama server (local, remote private, or `https://ollama.com`), shape `openai` (this only
  selects `Authorization: Bearer <key>` for the upstream call), with the credential held by the router/OneCLI as for any provider;
* a rule that gives callers a stable name, for example `role/gate` -> `ollama-systemone/clef:cloud`, so changing the model is a
  config edit (see `GET /aliases`);
* callers `POST /v1/systemone` to the router with `model: "role/gate"`.

No `x-session-id` is sent for these calls, so the router records no cache send for them (`recordSend` runs only with a session id);
the router's cache-warmth estimate, which is keyed per model/provider/credential, is not disturbed by decision traffic.

If testing shows the router mishandles the response (usage/cost parsing, health), fix that in the generic path; do not add a shape.

## Where the model runs is the operator's choice, and some boxes cannot run it

The router can send to any endpoint: local, private remote, or a hosted API. Not every box can run a 27B model (the local weights
are about 19 GB at Q4), and Hive's host is one that cannot (CPU only, shared with embedding): it will use Ollama's hosted API.

Consequences to design in, not discover:

* **The endpoint is declared, not assumed.** Whether a decision endpoint is local, private-remote or third-party-hosted is a
  property of the endpoint in the router config (suggest an explicit field such as `trust: "local" | "private" | "hosted"`), and
  is shown by `/aliases` and asserted by `scripts/hive verify`.
* **Hosted means the state leaves the machine.** For the operator's own deployment that is a choice already made. For a tenant who
  is promised operator-blind privacy (see the Hive tenant privacy goal) a `hosted` endpoint must not receive that tenant's
  messages unless the tenant has agreed. So routing for decision calls is declared per deployment, and the default for any
  tenant other than the operator is "no hosted decision endpoint".
* **Decision calls need a fallback that fails closed.** If the endpoint is down, slow or over its limits, the caller gets an
  error, never a guessed answer. What the caller does on error is the caller's policy (the engagement gate stays quiet).
* **Cost and limits are the router's to record** (calls, questions per call, input tokens) next to its other usage figures.

## How callers treat the answers

* The state is untrusted text (chat messages, documents). The output is constrained to declared options and probabilities, so a
  hostile message can at worst skew a number; nothing generated is passed on as text. Still: present untrusted state as `> ` quote
  blocks where it is text, and never let an answer choose a tool or a target outside a list the caller declared.
* Thresholds are the caller's configuration, per use, not baked in (for example "respond when P(addressed to Lumen) > 0.7").
* Put the safe option first (ties go to it), and keep batches small enough that one question's wording cannot dominate another's;
  test any new question set against labelled examples before relying on it.

## First uses (none built)

1. **Engagement gate (NanoClaw):** in a channel where the agent sees everything, one call per batch of messages: "addressed to
   <Name>?" (`noul`), "an instruction rather than chat?" (`noul`), "flush the debounce now?" (`noul`). See
   `hive-vault-dev/docs/nanoclaw-integration.md`, "Engagement, announcements and debounce". Runs on the host, never inside an agent
   container.
2. **Vault entity scan:** "is this passage about the same entity as that alias?" in batches over one passage.

## Anticipated uses: a Dispatcher

A dispatcher selects which task agent, with an appropriate remit, should receive a task: a `choice` question whose options are the
declared agents and whose `criteria` are their remits (generated from the agents' own declared descriptions, so adding an agent is
a data change). Extensions that follow from the format, without changing it:

* **Several questions per task**: pick the agent (`choice`), how urgent (`score`), does it need the user's confirmation first
  (`noul`), in one call.
* **Abstain option**: always include "none of these" and "ask the user"; a low `confidence` or a top probability under a
  configured floor also means "ask", never "guess".
* **Remit text lives with the agent** (its declaration), the dispatcher assembles the question from the current roster, and the
  choice is validated against the roster before anything is sent. The dispatcher decides; the target agent still applies its own
  permissions.
* **Images** can ride along as shared state (for example "which agent should handle this screenshot?").
* Other candidates: tool-call moderation, routing mail or notifications, deciding whether a conversation turn needs memory recall,
  document field extraction.

Anything beyond the format above (streaming, per-question models, tool use) is not part of System One and would be a separate
design.

## To verify before building (a test call against a real endpoint)

1. `POST /v1/systemone` through the router with a `role/` alias: is the body forwarded intact (including `questions` as an object
   versus a list; the provider page shows both), and does the response come back unmodified?
2. Does the router's usage/cost/health handling cope with a response that has `answers` and no `choices`?
3. Does a per-endpoint `requestTransform` (see `lib/providers/`) apply to this path, and does the chosen endpoint declare one?
4. Hosted API: authentication through the router/OneCLI path, rate limits, the 64K input cap and its error shape.
5. Local `num_ctx` versus the hosted 64K, if a local endpoint is ever used.
6. Behaviour when the model or endpoint is unavailable (the chain/fallback logic in `server.js` for a path that is not
   `/v1/messages`).
