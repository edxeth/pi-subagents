# 19: A child its caller's watcher stopped is reported as a normal completion

**What to fix:** When the caller's watcher reaps an auto-exit background child (its last text stayed the same past the grace, `createTerminalSummaryReaper` in `src/runtime/background-watch.ts`), the child's SIGTERM handler writes a normal `done` sidecar (`session_shutdown` in `src/tools/subagent-done.ts`), so the caller's result says "completed" with exit code 0 and the last text, and nothing says that the caller stopped the child. That kept issue 17 silent in every validator run that lost a report. Record a reap on the running record and name it in the result (its summary source and one line of the content), so a parent can tell a child that finished from one its watcher stopped.

**Blocked by:** none

**Status:** needs-triage

- [ ] A watcher test (`test/runtime/background-watch-settlement.test.ts`) for the result of a reaped child, red before the change.
- [ ] README "Child output" if the result text changes.
