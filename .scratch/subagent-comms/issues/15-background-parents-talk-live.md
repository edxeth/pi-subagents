# 15: Background parents talk with their running children

**What to build:** A background (`pi -p`) parent launches its children without blocking and stays alive until they report, so it can message and observe them while they run and hear their messages and questions live. Explicit sync launches (`async: false`) and mixed batches keep their barrier. This changes the documented rule that a `pi -p` parent waits for every launch (README "Launching and waiting" and the roster labels). Contract details: `.scratch/subagent-comms/design.md` section 0 (normative once ticket 01's ADR exists).

**Blocked by:** 14 (Wait for answers live)

**Status:** ready-for-agent

- [x] A background parent receives a child's question and answers it before the child ends.
- [x] Parent close policy, timeouts and the order of final reports are unchanged.
- [x] README and roster text are updated.
- [x] Live test built from `scripts/live-test-common.mjs` (registered as a `test:*` script), feature on and off, with at least two of the user-named models from different families (`zai/glm-5.3:max`, `anthropic/claude-opus-5-5:high`, `openai/gpt-6.1-sol:high`, passed through `PI_SUBAGENT_LIVE_MODEL`, never hardcoded); parent and child session JSONL read and the outcome recorded in the handoff.
- [ ] `npm run verify` passes on the final tree, and an independent reviewer approves the diff.

Implementer handoff (2026-10-27): the durable turn, the receiver and question-intake changes, the launch/roster/resume/prompt policy, README, ADR and GLOSSARY are committed (see `.scratch/subagent-comms/validation/15/design-decision.md`; focused suites in `validation/15/focused-tests.txt`). Not done yet: the real `pi -p` process tests (parent exits after the last report; SIGTERM to the parent during the durable turn; a child's timeout during it; feature off), and the live script `test:e2e-live-background-parent` with its two model runs. The first three boxes stay open until those exist.

Implementer handoff, part 2 (2026-10-27): real `pi -p` process tests in `test/runtime/durable-turn-process.test.ts` (parent exits after the last report, SIGTERM during the wait with the terminate close policy, a child's time limit during the wait, a question answered live; each with the durable turn on and off; red proofs in `validation/15/mutations.txt`), and the live script `test:e2e-live-background-parent` passing on and off with `zai/glm-5.3:max` and `anthropic/claude-opus-5-5:high` (`validation/15/live-outcomes.md`). The verify/review box stays open for the orchestrator.

Not started (2026-10-27, orchestrator): blocked by ticket 02 (marked blocked after its third review round; see its Blocker line), directly or through tickets 05 and 08. The merged first slice (tickets 01, 03, 04, 06, 07, 09, 11) is at feat/comms 1e8e91aa7.
