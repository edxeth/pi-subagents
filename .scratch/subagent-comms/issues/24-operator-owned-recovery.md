# 24: After a takeover, a later operator run can still nudge the model or close the pane

**What to fix:** An operator takeover (Escape, typed input, an aborted settlement, or Escape during Pi's overflow compaction, tickets 20 and 23) disables auto-exit until `/auto-exit` re-arms it. The `agent_end` handler of `src/tools/subagent-done.ts` still started the child's own recovery for every later run that the operator started, because it checked the latch only on the success path. In a pane the operator owns, a later run could therefore:

- end on a context overflow and start the 180 s deadline on Pi's overflow recovery (`src/tools/pi-native-recovery.ts`), which writes `error` and closes the pane when Pi's compaction does not finish;
- end on a retryable provider error and get the child's "continue" nudges (`src/tools/provider-error-recovery.ts`), then an `error` and a close when they run out;
- end on a permanent provider error and close the pane at once;
- end at a tool-use boundary and get the "continue" nudge, and after three such endings an `error` and a close.

This contradicts README "Child lifecycle" (`auto-exit`): after an Escape or operator input the child warns the operator and stays open until `/auto-exit`. It matters after ticket 23, because the operator's next prompt after a compaction Escape often overflows again.

Pre-existing on `cc0b3ac` and on the ticket 23 tree. Found by the semantics review (`~/.pi/artifacts/reviewer/compaction-abort-semantics-review-20261105-103944.md`, finding 5, probes B and C).

**Blocked by:** 20, 23.

**Decision (user):** fix now, as a separate commit from ticket 23. Once a takeover disables auto-exit, the child does not silently start its own recovery, nudges or forced close again until `/auto-exit`. The error is still reported when the operator quits without a later successful run, and a later successful run supersedes it. Background children and their retry policy are unchanged. Pi's own retry and compact-and-retry stay Pi's; no Pi setting is changed. `subagent_done` and question outcomes are separate contracts and are not changed.

**Status:** resolved. The implementation review of the stage 2 tree `08acfcc3df58def08dd493eb05bf15e3e5766208` (this ticket on top of the separate stage 1 commit `a7aef0517fbe893ba07ecd536f9a08801143171d`) approved it with no material findings (`~/.pi/artifacts/reviewer/operator-owned-recovery-stage2-review-20261105-121126.md`). `npm run verify` and changed-line coverage passed on that tree: `../validation/24/outcomes.md`, "Final combined stage 2 checks and review".

- [x] Regressions, red before the fix (`test/tools/subagent-done-operator-owned-recovery.test.ts`), pane unless named. For each of the four takeovers (Escape during the run, an operator steer, Escape before the run settles, Escape during the overflow compaction), a later operator prompt that overflows and whose Pi compaction fails, and one that ends on a retryable provider error, give no nudge, no verdict and no shutdown past every recovery window, and the quit reports that error. The same for a later overflow with no compaction, a later permanent provider error, three later tool-use boundary endings (quit reports `done`), and a retryable error in the same run as an operator steer.
- [x] Guards, green before and after: Pi's own compact-and-retry or Pi's own retry that recovers in an operator run leaves the pane open and the quit reports `done`. After `/auto-exit` the autonomous recovery is back: nudges, then the exhausted `error` and a close; the overflow fails at the 180 s window; the tool-use boundary nudge; the close on a permanent error. A `pi -p` child keeps its nudges and the overflow window after input.
- [x] Behavior pinned on purpose: an operator-owned run ends the earlier tool-use boundary chain, so after `/auto-exit` the count starts again (red before the fix: the operator's run was nudged).
- [x] Fix: one guard in the `agent_end` handler, after the aborted and held-input branch and before every recovery branch. In a pane whose latch is set, it records the run's error (or clears it on a success or a tool-use ending), resets the tool-use boundary count, cancels both recovery owners, and returns. Every takeover entry already cancels a recovery that is pending at the takeover; the guard stops later runs from arming a new one. A `pi -p` child skips the guard: it has no operator, and its process ends when the run settles.
- [x] README: no change; the code now does what "Child lifecycle" states.

Resolution: evidence, commands, the real-TUI runs and the final combined checks and review: `../validation/24/outcomes.md`.

Not changed: recovery in a pane that no one took over, background children, `/auto-exit` re-arm rules, Pi's retry and compaction settings, `subagent_done`, question outcomes, the answer hold, context reminders.
