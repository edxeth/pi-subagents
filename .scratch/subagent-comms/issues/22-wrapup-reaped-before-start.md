# 22: The caller's watcher stops a time-limit wrap-up continuation before it starts

**What to fix:** A time-limit wrap-up restart reuses the running record and resumes the same transcript. The terminal-summary reaper (`createTerminalSummaryReaper` in `src/runtime/background-watch.ts`) read that transcript from `running.launchEntryCount`, the start of the whole run. The continuation writes no transcript entry and no run-open marker until its own run starts, which takes seconds while Pi loads its extensions. When the interrupted generation's last message was assistant text (a coordinator that answered one report and holds for the next, or a child that holds for an answer), the reaper took that old text for the continuation's stable final report and sent SIGTERM about 2-3 s after the restart. The wrap-up report was never written, and the parent got the interrupted generation's interim text, as a failure (exit 1) when the signal landed before Pi installed its SIGTERM handler. Found by the adversarial ticket 19 review (`~/.pi/artifacts/reviewer/issue17-followups-ticket19-watcher-adversarial-review-20261105-072459.md`, P1); present on the baseline before ticket 19.

**Blocked by:** none

**Status:** resolved

- [x] A real-watcher, real-restart regression test with a continuation that starts slowly behind a gate the test controls, red before the change (`test/runtime/timeout-wrap-up-lingering-report.test.ts`).
- [x] The continuation's own lingering report is still reaped, with the ticket 19 notice and `watcher-reaped`.
- [x] The hard deadline still ends a continuation that never reports, and the result still recovers the interrupted generation's output from `launchEntryCount`.
- [x] An offline real-Pi second generation with a 1 s load-time extension: reaped on the baseline, completed with its own report after the change.

Resolution: Each watched generation gets its own transcript boundary for the reaper. The first generation keeps `launchEntryCount`; before a wrap-up continuation spawns, the watcher counts the transcript entries (the interrupted generation is proven stopped by then) and the continuation's reaper reads only entries after that count. `launchEntryCount` is unchanged, so result salvage, exit codes, status, timeout, abort and wrap-up precedence are unchanged. Evidence: `../validation/22/outcomes.md`.
