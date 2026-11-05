# Tickets 20 and 21: evidence

Baseline tree: `e0b68a5f6755984e26e8ad81910b6f3fabef2db9` (live main `d15e32185` plus the approved ticket 18/19 patch). Suite commands unset every inherited `PI_SUBAGENT_*` and use a home-disk `TMPDIR`. No paid model call; live two-model verification is left to the integration stage.

## Red before the fix
`red.log`: `node --test --test-concurrency=1 test/tools/subagent-done-recovery-supersede.test.ts` with only the tests added. Seven of eight fail for the stated reason:
- Ticket 20, pane, retryable error: the recovery sent `continue` after the aborted settlement.
- Ticket 20, pane, context overflow: the native-recovery deadline closed the pane (1 shutdown).
- Ticket 20, `pi -p`: the recovery sent `continue` after the aborted settlement.
- Ticket 21, live child / background job: the recovery sent `continue` to the recovered, held run.
- Ticket 21, queued input: the shutdown during the next run reported `error`, not `done`.
- Ticket 21, tool-use boundary: the third boundary ending failed the run (two nudges, not three).
The eighth test (continuation after staged success) passes on the baseline: it pins an existing contract (below).

`extraction-only.log`: after moving the overflow deadline to `src/tools/pi-native-recovery.ts` without the fix, the four recovery/auto-exit suites keep every existing test green and the same seven fail.

## Green after the fix
`green.log`: 8/8. `focused-green.log`: every `test/tools/subagent-done*.test.ts` suite, `question-outcome`, `answer-hold`, `subagent-context-reminders` and `provider-error-recovery`: 156 pass, 0 fail. `answer-wait-process.log`: the real `pi -p` answer-wait suite, 10/10.

## Mutation: continuation invalidates staged success
Ticket 18 stages success at `agent_end` and a later `agent_start` invalidates it. Fable's review found no retained test of that reset. Deleting `successPending = false;` from the `agent_start` handler makes "reports a permanent provider error from the continuation, not the staged success" fail: `done` is published at settlement (`mutation-invalidation.log`). The line was restored; the source hash before and after matched.

## Real SDK probe on the fixed tree
`sdk-probe-treatment.jsonl`: Sol's probe (`~/.cache/issue17-followups/sol-lifecycle-probe.mjs`, real offline Pi SDK session with the actual child extension, `SOL_REVIEW_ROOT` set to this worktree).
- `abort-recovery`: no sidecar and no shutdown 10.1 s after the aborted settlement (baseline: `error` and one shutdown, `~/.cache/issue17-followups/sol-abort-recovery-baseline.jsonl`).
- `recovered-child-hold`: no sidecar and no shutdown after the recovery deadline (baseline: `error` and one shutdown, row `recovered-child-hold` in `~/.cache/issue17-followups/sol-baseline-control.jsonl`).
- `custom-end`, `before-settle`, `native-retry`: unchanged, `done` with outputTokens 2 at settlement, one shutdown.
The live-child count is injected through the published-count boundary; no real nested child runs.

## Not verified here
Real TUI keyboard Escape, real nested children and jobs in a live run, the full suite, changed-line coverage, and live models. An Escape during Pi's overflow compaction is out of scope (ticket 20, Open).
