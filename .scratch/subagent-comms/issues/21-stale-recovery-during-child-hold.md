# 21: A recovered run keeps its old error while children or jobs hold it open

**What to fix:** At a successful `agent_end` the auto-exit child (`src/tools/subagent-done.ts`) returned early while queued input was pending, or while a live child or a background job (ADR 0007) kept the coordinator open, before it cleared the earlier provider error and cancelled its recovery. A successful turn after a retryable error therefore left the old recovery armed and the old error pending. In a held run, the recovery then nudged the model with `continue` or, at its last window, wrote an `error` verdict and shut the child down while its children still ran; a shutdown during the hold (the operator closing the pane, the caller's SIGTERM) reported the recovered error instead of `done`. The tool-use boundary chain was kept the same way, so a held successful turn did not restart it.

Pre-existing: the same failure on the baseline (`d15e32185`, row `recovered-child-hold` in Sol's baseline control). Found by Sol's review (`~/.pi/artifacts/reviewer/issue17-followups-sol-lifecycle-review-20261105-071544.md`); the queued-input form is the residual Fable named (`~/.pi/artifacts/reviewer/issue17-followups-fable-evidence-review-20261105-072500.md`, row 18.7).

**Blocked by:** none

**Status:** resolved

- [x] Regressions, red before the fix (`test/tools/subagent-done-recovery-supersede.test.ts`, "successful turn while the run stays open"): a retryable error, Pi's retry succeeds, then a live child (pane) or a running background job (`pi -p`) holds the run: no nudge, no shutdown and no verdict past every recovery window, and a shutdown reports `done`; the same with queued input pending at the successful end, shut down during the next run; two tool-use boundary nudges, a held successful turn, then a third boundary ending is nudged instead of failing the run.
- [x] Fix: a successful assistant turn clears the pending error, the recovery chains and both recovery timers before the checks that decide whether the run can close.

Resolution: The success cleanup no longer depends on the run being eligible to close. The hold itself is unchanged: the run stays open until its children and jobs end. Evidence: `../validation/20-21/outcomes.md`. Combined-tree verification, independent review and validator evidence: `../validation/20-22-integration.md`.
