# 02: Escape keeps a child's final result

**What to build:** Code reading shows that when a child's result arrives while the parent model is mid-turn and the user presses Escape before the next tool boundary, Pi clears the queued result message, so the parent model never sees that child's result. Reproduce it first. If it reproduces, make the result reach the parent's transcript after the stopped run, once, without starting the run the user just stopped. If it does not reproduce, close the ticket with the evidence.

**Blocked by:** None (can start immediately).

**Status:** blocked

- [x] A focused regression test fails on the current code for the intended reason (or the ticket closes with the non-reproduction evidence).
- [x] After the fix the result is recorded once in the parent's transcript after the aborted run and does not trigger a new turn.
- [x] A result that arrives while the parent is idle still wakes it, as before.
- [ ] Live TUI repro per `scripts/AGENTS.md` (the prompt submitted after startup), with the user-named models.
- [ ] `npm run verify` passes on the final tree, and an independent reviewer approves the diff.

Blocker (2026-10-26, orchestrator): the fix lives on branch `comms/02-escape-keeps-child-results` (tip 7124dd472, tree 30d26e87578ed1c540f7138abd43674636e16148, module `src/runtime/steer-survives-escape.ts`). The bug reproduced against installed Pi 1.4.0 (three red tests before the fix). The pre-merge review went through the three repair rounds the loop allows (reports: `~/.pi/artifacts/reviewer/comms-02-review-20261026-213516.md`, rounds 0 to 3; writers' report `~/.pi/artifacts/worker/comms-02-20261026-211941.md`); each round closed the previous findings, and the round-3 closure found one new P1 that stays open, so the loop rule marks the ticket blocked and the tree is not merged:

- P1 `src/runtime/steer-survives-escape.ts:125`: when the idle poll releases two held reports in one tick, the first send starts a new run, and the second send bypasses the adapter's per-message state check, so it enters Pi's clearable steer queue unprotected; an Escape during that run's earlier `before_agent_start` handler drops it for good (reproduced on Pi 1.4.0 with two reports held during a manual compaction: A once, B never). Recommended fix (reviewer): release each held item through the adapter's normal per-message send path instead of the raw bulk loop, with a two-report regression (Escape during the poll-triggered wake) and a no-Escape ordering control.

Blocked by this ticket: 05 (and through it 08, 12, 14, 15). The user decides whether to allow a fourth repair round.
