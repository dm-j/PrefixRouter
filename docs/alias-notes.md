# Alias Notes

Freeform, human-written history of what's been tried behind each named
model role (`config.json`'s `role/*` rules) and how it went. `GET /aliases`
answers "what does this role resolve to *right now*" — this file answers
"what did we try before, and why did we move on (or not)." Newest entry
first within each role's section.

## `role/conversational-agent`

Lumen's (NanoClaw agent group `lumen-dmj`) main conversational model.

- **2026-09-02 — `ollama/glm-5.3-flash:cloud`** — swapped in to try. No
  track record yet under this alias.
- **2026-08-?? – 2026-09-02 — `ollama/gemma4:31b-cloud`** — solid.
  Handled Lumen's day-to-day conversational load well; no quality
  complaints recorded before the swap to GLM 5.3 Flash. Good fallback
  candidate if GLM 5.3 Flash underperforms.

## `role/cheap-worker`

Projected-sessions briefing compiler (`lumen-dmj`) + `departure`
(monotask-agent experiment, since removed).

- **2026-08-28 — `fireworks/accounts/fireworks/models/gpt-oss-120b`** —
  current. Swapped in after Fireworks deprecated `gpt-oss-20b` (was
  failing outright, "model may not exist or you may not have access to
  it"). No quality complaints yet since the swap.
- **2026-08-05 – 2026-08-28 — `fireworks/accounts/fireworks/models/gpt-oss-20b`** —
  worked fine as the briefing model until Fireworks deprecated it.
