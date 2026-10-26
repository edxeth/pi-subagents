# 10: Stuck signs and needs-attention alerts

**What to build:** The status digest shows stuck signs as facts, and the parent gets one alert when a child needs attention. Signs: the same call with the same arguments and result 3 times in a row; the same call failing 3 times in a row; no activity past 60 s, scaled 2x, 5x, 10x for medium, high and xhigh thinking; context at 90% or more; the open tool's age as information only. Alerts: the same call and result 5 times in a row, or the same call failing 4 times in a row; to the direct parent only; one per child, generation and reason; at most 8 per task; no wake after Escape; the alert lists the options (message it once, `subagent_kill` and `subagent_resume` with guidance, or tell its own parent or the user). No automatic kill. Contract details: `.scratch/subagent-comms/design.md` section 0 (normative once ticket 01's ADR exists).

**Blocked by:** 09 (Observe direct children)

**Status:** ready-for-agent

- [x] Counters count only the child's own actions; a nudge message does not reset them.
- [x] Codemode scripts and sync waits on its own children never raise an alert.
- [x] Done and failed are not alerts (results already arrive).
- [x] Deduplication and the 8-alert budget are tested; a final result is never suppressed.
- [x] Live test built from `scripts/live-test-common.mjs` (registered as a `test:*` script), feature on and off, with at least two of the user-named models from different families (`zai/glm-5.3:max`, `anthropic/claude-opus-5-5:high`, `openai/gpt-6.1-sol:high`, passed through `PI_SUBAGENT_LIVE_MODEL`, never hardcoded); parent and child session JSONL read and the outcome recorded in the handoff. Scenario: a child repeating a failing command raises exactly one alert.
- [ ] `npm run verify` passes on the final tree, and an independent reviewer approves the diff.
