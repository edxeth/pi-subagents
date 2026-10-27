# 10: Stuck signs and needs-attention alerts

**What to build:** The status digest shows stuck signs as facts, and the parent gets one alert when a child needs attention. Signs: the same call with the same arguments and result 3 times in a row; the same call failing 3 times in a row; no activity past 60 s, scaled 2x, 5x, 10x for medium, high and xhigh thinking; context at 90% or more; the open tool's age as information only. Alerts: the same call and result 5 times in a row, or the same call failing 4 times in a row; to the direct parent only; one per child, generation and reason; at most 8 per task; no wake after Escape; the alert lists the options (message it once, `subagent_kill` and `subagent_resume` with guidance, or tell its own parent or the user). No automatic kill. Contract details: `.scratch/subagent-comms/design.md` section 0 (normative once ticket 01's ADR exists).

**Blocked by:** 09 (Observe direct children)

**Status:** blocked

- [x] Counters count only the child's own actions; a nudge message does not reset them.
- [x] Codemode scripts and sync waits on its own children never raise an alert.
- [x] Done and failed are not alerts (results already arrive).
- [x] Deduplication and the 8-alert budget are tested; a final result is never suppressed.
- [x] Live test built from `scripts/live-test-common.mjs` (registered as a `test:*` script), feature on and off, with at least two of the user-named models from different families (`zai/glm-5.3:max`, `anthropic/claude-opus-5-5:high`, `openai/gpt-6.1-sol:high`, passed through `PI_SUBAGENT_LIVE_MODEL`, never hardcoded); parent and child session JSONL read and the outcome recorded in the handoff. Scenario: a child repeating a failing command raises exactly one alert.
- [ ] `npm run verify` passes on the final tree, and an independent reviewer approves the diff.

Blocker (2026-10-27, orchestrator): the feature lives on branch `comms/10-stuck-signs-and-alerts` (tip 40efbd18e, tree 6647339614214b68e00d355bbe8f73ddef6d16eb; modules `src/session/child-call-streak.ts`, `src/runtime/child-attention.ts`, `src/runtime/attention-alerts.ts`, `src/runtime/observable-children.ts`; the branch has tickets 06 and 07 merged). The stuck signs and the pi -p live test are done (one alert on, none off, with zai and opus). The pre-merge review went through the three repair rounds the loop allows (reports: `~/.pi/artifacts/reviewer/comms-10-review-20261026-231321.md`, rounds 0 to 3; writers' report `~/.pi/artifacts/worker/comms-10-20261026-230500.md`). Round 3 replaced the steer-queue delivery with a queue-free design (idle send, injection at `agent_before_settle`, no-turn record after an aborted settle), which closed every earlier finding; its closure found one new P1 that stays open, so the loop rule marks the ticket blocked and the tree is not merged:

- P1 `src/runtime/attention-alerts.ts:298-306`: a `/reload` resets the per-instance busy gate (`runActive`) while an aborted run's settle handlers may still be running (Pi reports idle before it finishes awaiting them), so a fresh poller installed by the reload takes a due alert and schedules an idle wake that Pi executes after the old aborted settle: the parent runs again after Escape without a new prompt (reproduced: two model requests instead of one; the alert charged once). Recommended fix (reviewer): keep the in-flight run/settle state across reload in the versioned slot and fence the old runtime's handlers during the handoff; a real-session regression for Escape, then a slow earlier settle handler, then reload, then no new model request. Do not reconstruct the gate from `ctx.isIdle()` alone.

Nothing else is blocked by this ticket (13 depends on 09 and 12). The user decides whether to allow a fourth repair round.
