# 10: Stuck signs and needs-attention alerts

**What to build:** The status digest shows stuck signs as facts, and the parent gets one alert when a child needs attention. Signs: the same call with the same arguments and result 3 times in a row; the same call failing 3 times in a row; no activity past 60 s, scaled 2x, 5x, 10x for medium, high and xhigh thinking; context at 90% or more; the open tool's age as information only. Alerts: the same call and result 5 times in a row, or the same call failing 4 times in a row; to the direct parent only; one per child, generation and reason; at most 8 per task; no wake after Escape; the alert lists the options (message it once, `subagent_kill` and `subagent_resume` with guidance, or tell its own parent or the user). No automatic kill. Contract details: `.scratch/subagent-comms/design.md` section 0 (normative once ticket 01's ADR exists).

**Blocked by:** 09 (Observe direct children)

**Status:** done

- [x] Counters count only the child's own actions; a nudge message does not reset them.
- [x] Codemode scripts and sync waits on its own children never raise an alert.
- [x] Done and failed are not alerts (results already arrive).
- [x] Deduplication and the 8-alert budget are tested; a final result is never suppressed.
- [x] Live test built from `scripts/live-test-common.mjs` (registered as a `test:*` script), feature on and off, with at least two of the user-named models from different families (`zai/glm-5.3:max`, `anthropic/claude-opus-5-5:high`, `openai/gpt-6.1-sol:high`, passed through `PI_SUBAGENT_LIVE_MODEL`, never hardcoded); parent and child session JSONL read and the outcome recorded in the handoff. Scenario: a child repeating a failing command raises exactly one alert.
- [x] `npm run verify` passes on the final tree, and an independent reviewer approves the diff.


Nothing else is blocked by this ticket (13 depends on 09 and 12). The user decides whether to allow a fourth repair round.

Resolution: done (2026-10-27, after the user lifted the three-round limit). Merge commits cc43f586e (feature, rounds 0 to 5) and 58cde25d1 (round 6) on feat/comms; modules src/session/child-call-streak.ts, src/runtime/child-attention.ts, attention-alerts.ts, observable-children.ts, and the shared reload-safe run gate src/runtime/unsettled-run.ts (per consumer, keyed by the session a runtime serves; also used by the letter receiver in receiver-delivery-state.ts, which had the same wake-after-Escape defect). Reviews: ~/.pi/artifacts/reviewer/comms-10-review-20261026-231321.md (rounds 0 to 5; round 4 closed the reload gate, round 5 the first-consumer release) and comms-10-round6-review-20261027-095021.md (APPROVE bound to tree 66bca131 with the serialized verify: 3129 pass, 5 skipped, 0 fail; validation/10/verify-66bca131.log). The first verify on cc43f586e failed one test (two receivers of different sessions in one process shared the gate), fixed in round 6. Evidence: .scratch/subagent-comms/validation/10/ (round4 to round6 red/green and mutations, round4-live-*.txt and round5-live-glm.txt for the pi -p stuck-alert scenario on and off, herdr-zai.txt, herdr-anthropic.txt and the session files: one subagent_attention alert with reason same-failure and count 4, the child's subagent_result still arriving, no second alert, with glm twice and opus).
