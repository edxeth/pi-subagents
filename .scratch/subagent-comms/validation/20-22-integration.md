# Tickets 20 to 22: integration evidence

Status: verified and approved as an implementation in an isolated worktree (implementation tree `162b558f659afe660b73d97000a254bc04ed3809`). Integration into live main and its smoke check are separate operations; this note records neither.

## Combined tree

Live main `d15e32185` plus three patches under `~/.cache/issue17-followups/repairs/`, applied in this order: `approved-baseline.patch` (approved tickets 18 and 19, tree `e0b68a5f6755984e26e8ad81910b6f3fabef2db9`), `recovery.patch` (tickets 20 and 21) and `wrapup.patch` (ticket 22). Applied in that order to a scratch index, they give the integrated baseline tree `13f93fb7769112ec46685c87e2b3ea72921675d4`, the same tree as `integrated-baseline.patch`. Each repair was written and tested separately on `e0b68a5f`, not on the combined tree.

The integration changes below give the final implementation tree `162b558f659afe660b73d97000a254bc04ed3809` (`~/.pi/agent/agents/tools/review/tree-id.sh` on the integration worktree `/home/devkit/.herdr/worktrees/pi-subagents/issue17-followups`). It differs from `13f93fb7` only in `test/test.ts`, this note and ticket 18. No source file differs.

## Approved repair scope

- Ticket 20 (`../issues/20-recovery-after-settlement-abort.md`): an aborted settlement cancels the provider-error recovery and the Pi-native overflow deadline, in a pane and in `pi -p`.
- Ticket 21 (`../issues/21-stale-recovery-during-child-hold.md`): a successful assistant turn clears the pending error and both recoveries before the checks that keep the run open (queued input, live children, background jobs).
- Ticket 22 (`../issues/22-wrapup-reaped-before-start.md`): the caller's terminal-summary reaper reads a wrap-up continuation's transcript from that generation's entry count, not from `launchEntryCount`.

## Worker evidence (per repair, on `e0b68a5f`)

- Tickets 20 and 21: `20-21/outcomes.md` (red 7/8 with the eighth pinning an existing contract, green 8/8, focused suites 156/156, real `pi -p` answer-wait suite 10/10, one mutation, real offline SDK probe).
- Ticket 22: `22/outcomes.md` (red 2 new cases, green 3/3, one mutation, related suites 121/121, offline real-Pi second generation 3/3 baseline reaped and 3/3 fixed).

## Integration changes

- `test/test.ts` imports `test/tools/subagent-done-recovery-supersede.test.ts` next to the existing recovery suite. Without it, `npm test` does not run the new suite and `npm run check:dead-code` reports it as an unused file (the worker's only dead-code finding). The ticket 22 suite was already registered.
- `../issues/18-done-before-settle.md` states the scope of its pane evidence (a real TUI child with a deterministic caller that emulates the sidecar poll, no retained real-parent test), the uncovered delivery released after settlement, and links to tickets 20 to 22.

## Final combined verification

All three commands ran in the integration worktree, through `/home/devkit/.cache/issue17-followups/wt.sh` (it unsets inherited `PI_SUBAGENT_*` variables). The independent review below judged them as the checks of tree `162b558f`.

- `npm run verify` (`verify3`): exit 0, 1126.6 s. Typecheck, lint, format check, dead-code check and size check passed. Tests: 3655 in total, 3650 passed, 0 failed, 5 skipped (four tmux backend cases and one live DeepSeek probe, marked skip). Log: `/home/devkit/.cache/issue17-followups/final/verify3/log`.
- First changed-line coverage command (`coverage3`): exit 2 after 0.3 s. The command was malformed: the seventh `--files` entry, `src/tools/pi-native-recovery.ts`, came after `--out`, so `gate.py` stopped with `unrecognized arguments: src/tools/pi-native-recovery.ts` and measured nothing. This is a failed command, not a product failure. The result is kept as it was. Log: `/home/devkit/.cache/issue17-followups/final/coverage3/log`.
- Corrected changed-line coverage (`coverage4`, the same command with that file moved into `--files`, no checkout change): exit 0, `GATE PASS`, 130.1 s, no mutation run. Scope: lines changed since `d15e32185` in all seven behavior source files (`src/runtime/background-exit-summary.ts`, `src/runtime/background-watch.ts`, `src/runtime/result-router.ts`, `src/runtime/wait-result.ts`, `src/tools/child-shutdown.ts`, `src/tools/subagent-done.ts`, `src/tools/pi-native-recovery.ts`). Result: 190 of 190 changed executable lines covered, none uncovered. The branch policy is `none`: the report lists partially covered branch lines as residue, so it is no proof of branch coverage. The file hashes in the report match these seven files in tree `162b558f`. The change to `src/types.ts` is types only; typecheck covers it. Log: `/home/devkit/.cache/issue17-followups/final/coverage4/log`. Report: `/home/devkit/.cache/issue17-followups/coverage4/report.json`.

## Independent review

`/home/devkit/.pi/artifacts/reviewer/issue17-combined-repairs-review-20261105-071745.md`: APPROVE, no material findings. The reviewer read the complete diff against `d15e32185` (52 files), names reviewed tree `162b558f659afe660b73d97000a254bc04ed3809`, and judged the original results of the three commands above, including the failed `coverage3` command. The approval covers that tree only, not edits made after it.

## Validator evidence

Source: `/home/devkit/.pi/artifacts/validator/combined-repairs-validation-20261105-080000.md`. Raw logs and scripts: `/home/devkit/.cache/issue17-followups/repairs/validator/`. Live artifacts: `/home/devkit/.cache/issue17-followups/repairs/live/`. These are the validator's own measurements, separate from the worker evidence above. The validator ran on the integrated baseline tree `13f93fb7` (same source as `162b558f`) and compared it with the approved tree `e0b68a5f`.

- Focused suites: `test/tools/subagent-done-recovery-supersede.test.ts` 8/8 and `test/runtime/timeout-wrap-up-lingering-report.test.ts` 3/3 passed. With the `e0b68a5f` source, 7 of 8 and 2 of 3 failed for the intended reasons.
- Ticket 20, real interactive Pi in tmux with an offline provider that returns one injected error (no model call): a real Escape during `agent_before_settle` gave an aborted settlement. Past the 10 s recovery delay there was no nudge, no verdict, and the pane stayed open; an operator follow-up then ran, and the pane still stayed open (`t20-tui/`). With `e0b68a5f` the same sequence wrote an `error` verdict at 10.8 s and closed the pane (`t20-base-tui/`). The `pi -p` variant kept the `error` verdict (`t20-print/`), but `e0b68a5f` gave the same result, so it shows only that the error is retained.
- Ticket 21, real Pi SDK probe with an injected live-child count of one (`sdk-probe.jsonl`, scenario `recovered-child-hold`): after the recovery deadline, no shutdown and no verdict.
- Ticket 22, real `pi -p` replacement generation with a 1 s slow startup, 3 runs on each tree: the `e0b68a5f` watcher sent SIGTERM before the replacement's `session_start` and reported the first generation's text as failed (`probe-base.log`); the fixed watcher sent no signal and returned the replacement's report, completed, exit 0 (`probe-fixed.log`).
- Live compatibility only, one Anthropic and one OpenAI model: a real TUI Escape during `agent_before_settle` gave an aborted settlement, the "Auto-exit disabled" status and an automatic wake reply; a lingering-watcher `pi -p` run gave no early verdict and returned the continued report with `watcher-reaped` provenance and exit 0. These model runs did not produce a provider error, a context overflow, a child or job hold, or a wrap-up restart. They do not reproduce tickets 20 to 22.

## Open uncertainty

- An Escape while Pi's overflow compaction runs aborts the compaction's signal and fails the run at once, before any `agent_settled`. This behavior is unchanged; whether that abort is an operator takeover was not investigated (ticket 20, Open). The cancellation of the overflow deadline at an aborted settlement is unit-tested only; no real compaction was run. Later work: ticket 23 (`issues/23-compaction-abort-takeover.md`, evidence `validation/23/outcomes.md`) makes that abort an operator takeover in a pane, with real-TUI runs of a real overflow compaction; the checks above ran before it and are not repeated there.
- A report that the Escape-safe delivery adapter holds during `agent_before_settle` is released after settlement, after `done` is written. Sol's probe (`~/.cache/issue17-followups/sol-held-report.jsonl`) and the validator's `held-report` scenario (run on `13f93fb7`) show this with a live-child count of zero only. They do not establish whether the normal tracked-child path reaches this state, and delivery released after settlement is not verified (ticket 18, "Not covered").
- Not run: a ticket 21 hold with real nested children in a live run (the SDK probe injects the child count; the unit test runs a real background job in `pi -p`), and the live Herdr wrap-up script `scripts/test-live-herdr-timeout-wrap-up.mjs`.
