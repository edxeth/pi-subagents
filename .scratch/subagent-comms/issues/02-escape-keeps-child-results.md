# 02: Escape keeps a child's final result

**What to build:** Code reading shows that when a child's result arrives while the parent model is mid-turn and the user presses Escape before the next tool boundary, Pi clears the queued result message, so the parent model never sees that child's result. Reproduce it first. If it reproduces, make the result reach the parent's transcript after the stopped run, once, without starting the run the user just stopped. If it does not reproduce, close the ticket with the evidence.

**Blocked by:** None (can start immediately).

**Status:** ready-for-agent

- [ ] A focused regression test fails on the current code for the intended reason (or the ticket closes with the non-reproduction evidence).
- [ ] After the fix the result is recorded once in the parent's transcript after the aborted run and does not trigger a new turn.
- [ ] A result that arrives while the parent is idle still wakes it, as before.
- [ ] Live TUI repro per `scripts/AGENTS.md` (the prompt submitted after startup), with the user-named models.
- [ ] `npm run verify` passes on the final tree, and an independent reviewer approves the diff.
