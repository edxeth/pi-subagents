# 02: Escape keeps a child's final result

**What to build:** Code reading shows that when a child's result arrives while the parent model is mid-turn and the user presses Escape before the next tool boundary, Pi clears the queued result message, so the parent model never sees that child's result. Reproduce it first. If it reproduces, make the result reach the parent's transcript after the stopped run, once, without starting the run the user just stopped. If it does not reproduce, close the ticket with the evidence.

**Blocked by:** None (can start immediately).

**Status:** done

- [x] A focused regression test fails on the current code for the intended reason (or the ticket closes with the non-reproduction evidence).
- [x] After the fix the result is recorded once in the parent's transcript after the aborted run and does not trigger a new turn.
- [x] A result that arrives while the parent is idle still wakes it, as before.
- [x] Live TUI repro per `scripts/AGENTS.md` (the prompt submitted after startup), with the user-named models.
- [x] `npm run verify` passes on the final tree, and an independent reviewer approves the diff.


Blocked by this ticket: 05 (and through it 08, 12, 14, 15). The user decides whether to allow a fourth repair round.

Resolution: done (2026-10-27, after the user lifted the three-round limit). Merge commits cbf8f0688 (feature, tree 346ec11b) and 80e483b36 (the registration-gating expectation of the adapter's message_start handler) on feat/comms; module src/runtime/steer-survives-escape.ts, sink src/runtime/parent-delivery.ts. The bug reproduced against Pi 1.4.0 (three red real-session tests before the fix). Review: ~/.pi/artifacts/reviewer/comms-02-review-20261026-213516.md, rounds 0 to 6 plus the binding (round 4 closed the idle-poll loss; round 5 the settle-release deferred wakes; round 6 the reload-safe pending wake and held group); final APPROVE bound to tree e98023249dc1b831ab8f1a609cc50ea342f1d7f0 with the serialized verify on 80e483b36 (3165 pass, 5 skipped, 0 fail; validation/02/verify-b36bb069.log). Evidence: .scratch/subagent-comms/validation/02/ (round1 to round6 red/green, mutations.txt, the Pi 1.4.0 hooks register, herdr-zai.txt and herdr-anthropic.txt with the parent and child session files: one subagent_result after the aborted run, no run start in the 15 s window, the follow-up prompt reads it). Writers' reports: comms-02-20261026-211941.md and comms-02-round4-20261027-092529.md (rounds 4 to 6).
