# 15: Background parents talk with their running children

**What to build:** A background (`pi -p`) parent launches its children without blocking and stays alive until they report, so it can message and observe them while they run and hear their messages and questions live. Explicit sync launches (`async: false`) and mixed batches keep their barrier. This changes the documented rule that a `pi -p` parent waits for every launch (README "Launching and waiting" and the roster labels). Contract details: `.scratch/subagent-comms/design.md` section 0 (normative once ticket 01's ADR exists).

**Blocked by:** 14 (Wait for answers live)

**Status:** ready-for-agent

- [ ] A background parent receives a child's question and answers it before the child ends.
- [ ] Parent close policy, timeouts and the order of final reports are unchanged.
- [ ] README and roster text are updated.
- [ ] Live test built from `scripts/live-test-common.mjs` (registered as a `test:*` script), feature on and off, with at least two of the user-named models from different families (`zai/glm-5.3:max`, `anthropic/claude-opus-5-5:high`, `openai/gpt-6.1-sol:high`, passed through `PI_SUBAGENT_LIVE_MODEL`, never hardcoded); parent and child session JSONL read and the outcome recorded in the handoff.
- [ ] `npm run verify` passes on the final tree, and an independent reviewer approves the diff.

Not started (2026-10-27, orchestrator): blocked by ticket 02 (marked blocked after its third review round; see its Blocker line), directly or through tickets 05 and 08. The merged first slice (tickets 01, 03, 04, 06, 07, 09, 11) is at feat/comms 1e8e91aa7.
