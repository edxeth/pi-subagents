# Ticket 24 evidence

Baseline: the ticket 23 tree `4cdab3d65fd71652cc3a2a36a6cb34eab5f64eec` (commit `cc0b3ac` plus the stage 1 patch; its `src/tools/subagent-done.ts` sha256 `a602aa2602e445393cd353757ad6574775f95759bbdcd4e6ba249b165a49c13b`). Pi 1.4.0 from the checkout's `node_modules` (`bun install --frozen-lockfile`). All runs: every inherited `PI_SUBAGENT_*` (real TUI: every `PI_*`) unset, `TMPDIR` under `~/.cache/pi-settlement-boundaries/operator-recovery`, no model calls (offline scripted provider).

Final source: `src/tools/subagent-done.ts` sha256 `39e1c1ee9e0a728cd65e7e7ddc3ee495303eceb161b655dab843e9ae05829902` (565 lines); `src/tools/pi-native-recovery.ts` and `src/tools/provider-error-recovery.ts` unchanged (`tui/src-sha256.txt`).

## Focused suites

Command: `run-focused.sh.txt` (argument 1 is the checkout): the new suite, the ticket 23 suite, both recovery suites, the auto-exit notification suite, signal cleanup, `subagent-done.test.ts` and `test/runtime/steer-survives-escape.test.ts`.

- `red.txt`: the final tests against the baseline `src/tools/subagent-done.ts` (from the index of the ticket 23 tree): 131 pass, 13 fail, all in the new suite. Each fails on its first operator-owned assertion: "the pane stays open" (7: the overflow deadline, the permanent-error close, the tool-use exhaustion), "no autonomous nudge" (5: provider nudges), or the nudge list (1: the operator's tool-use ending was nudged). The guards (`/auto-exit` re-arm, `pi -p`, Pi's own recovery) pass on the baseline, as they must.
- `green.txt`: the same command on the final source: 144/144 pass.
- Wider: every suite that loads the child extension (23 files, `grep -rlE "subagentDoneExtension|loadRecoveryChild|tools/subagent-done.ts" test`): 249/249 pass (`green-related.txt`).

## Mutations (each reverted; source sha256 checked after)

Each `mutation-*.txt` holds the diff (`-` final, `+` mutated) and the focused run.

| Mutation | Result |
| --- | --- |
| M1: no `isInteractive` check (a `pi -p` child whose latch is set stops its recovery) | 2 fail: both `pi -p` cases |
| M2: the operator-owned run drops its error (`pendingProviderError = null`) | 11 fail: every case whose quit must report the error |
| M3: no reset of the tool-use boundary count | 1 fail: the fresh-count case |
| M4: a successful operator-owned run keeps an earlier error | 3 fail: Pi's own compact-and-retry, Pi's own retry, and ticket 23's "reports done when the operator quits after a successful turn" |
| Not mutated: the guard's two cancel calls | Equivalent today: every takeover entry (the `input` handler, the aborted `agent_end` branch, the aborted `agent_settled` branch, the ticket 23 compaction takeover) cancels both recovery owners, and the answer-hold Escape happens only after a successful end, which cancelled them; with the guard nothing arms them in an operator-owned run. They keep the success path's cancels, which this branch replaces for an operator-owned success. |

## Real Pi TUI

Harness: `tui/run-tui.mjs.txt`, `tui/provider.mjs.txt`, `tui/observer.mjs.txt`, copied from the ticket 23 harness (`../23/tui/`); changes in `tui/run-tui-changes-from-ticket23-harness.diff.txt` and `tui/provider-changes-from-ticket23-harness.diff.txt`: `FOLLOWUP_CASE` picks what the operator's follow-up meets (`overflow-fail`: the follow-up overflows and Pi's second overflow compaction fails; `overflow-ok`: it overflows and the compaction succeeds; `retryable`: every later turn fails with "Connection error."), `FOLLOWUP_WAIT_MS` samples the sidecar and the pane once a second after the follow-up, `RETRY=1` turns on Pi's own retry (2 retries, 500 ms base), `RECOVERY_DELAYS_MS` sets the child's provider-recovery windows. Keys are tmux key names; no run sends a signal. Each takeover run: the first prompt overflows, Pi's overflow compaction starts, Escape cancels it (ticket 23 takeover: "Auto-exit disabled" shown), 8 s later the operator types "operator follow-up", then the observe window, then C-d. "Before" loads the ticket 23 source (a copy of the baseline `src/`), "after" the final source. The real 180 s deadlines ran; no fake clock.

```
cd ~/.cache/pi-settlement-boundaries/operator-recovery/tui && env $(env | grep -o '^PI_[A-Z_]*' | sed 's/^/-u /') TMPDIR=$PWD/tmp \
  REPO=<checkout> SRC=<source> CASE=escape KEY=Escape WAIT_MS=8000 FOLLOWUP=1 FINAL_KEY=C-d FOLLOWUP_CASE=<case> FOLLOWUP_WAIT_MS=<ms> [RETRY=1 RECOVERY_DELAYS_MS=10000,11000,12000] node run-tui.mjs <label>
```

| Run (`tui/<label>/result.json`) | Settings | Result |
| --- | --- | --- |
| `before-overflow-fail` | ticket 23 source, overflow-fail, 200 s window | The follow-up overflows; Pi starts its second overflow compaction (willRetry), which fails 1.5 s later (`session_compact_failed{aborted:false}`). The child's deadline fires: `error` (overflow) and the pane closes 180.06 s after that `session_before_compact` (180.9 s after the follow-up). The defect. |
| `after-overflow-fail` | final source, same | Same Pi events. No verdict and the pane alive 200 s after the follow-up; the screen shows the failed recovery and "Auto-exit disabled". C-d writes `error` with the overflow message. |
| `before-retryable` | ticket 23 source, retryable, Pi retry on, windows 10/11/12 s, 70 s window | Pi's own retries: two `agent_start` with no `input` (requests 4, 5) after the follow-up's error. After the run settles, the child sends `input{source:"extension", text:"continue"}` 10.0 s later and again 11.0 s after the next settle (each followed by Pi's own retries), then writes "Provider/agent error recovery exhausted after 3 …" and closes the pane 38.4 s after the follow-up. The defect. |
| `after-retryable` | final source, same | Pi's own two retries still run (requests 4, 5). No extension input, no verdict, pane alive 70 s after the follow-up. C-d writes `error` "Connection error.". |
| `after-overflow-ok` | final source, overflow-ok | Pi's second overflow compaction succeeds (`session_compact{willRetry:true}`) and Pi retries: `RETRY-OK`. Pane stays open (the operator owns it); C-d writes `done`. |
| `after-autonomous-compaction-fail` | final source, `CASE=fail KEY=none FOLLOWUP=0`, 190 s window | Control without a takeover: Pi's overflow compaction fails, and the child writes `error` and closes the pane 180.06 s after `session_before_compact`, as before. |

What tells the child's recovery from Pi's: the child's nudge is an `input` event with `source: "extension"` and the text "continue"; Pi's retry starts a new `agent_start` and request with no `input` event, and Pi's compact-and-retry shows as `session_before_compact`/`session_compact`.

Not run: a real takeover by an operator steer or by Escape before settlement followed by an overflow (unit-tested for all four takeovers), a real permanent error or tool-use boundary ending in an operator run (unit-tested), `/auto-exit` in the real TUI (unit-tested), other terminals than tmux.

## Fast checks

`fast-checks.txt`: `npm run typecheck`, `lint`, `format:check`, `check:dead-code`, `size`, all exit 0. The implementation worker did not run the full suite, `npm run verify` or coverage; the parent ran them on the combined tree (next section).

## Final combined stage 2 checks and review

Tree `08acfcc3df58def08dd493eb05bf15e3e5766208` (`~/.pi/agent/agents/tools/review/tree-id.sh`): this ticket on top of the separate stage 1 commit `a7aef0517fbe893ba07ecd536f9a08801143171d` (ticket 23 and the deferred-report regression); against that commit the diff is 40 files, 4046 added lines, no removed lines. The focused, mutation and real-TUI runs above are the implementation worker's; the checks below are the parent's, each run once in its checkout through `~/.cache/pi-settlement-boundaries/wt.sh` (it changes to the checkout, unsets inherited `PI_SUBAGENT_*` and sets a home-disk `TMPDIR`). The exact commands are in `command.json` of each run directory.

- `npm run verify` (typecheck, lint, format:check, check:dead-code, size, full test suite): exit 0 after 1503.1 s; every fast stage passed; 3685 tests, 3680 pass, 0 fail, 0 cancelled, 5 skipped. The 5 skips are existing opt-in cases (the DeepSeek live probe and four tmux integration cases), not new in this diff. The full suite runs this ticket's suite ("subagent-done.ts recovery in a run the operator owns (ticket 24)") and the ticket 23 suite. Command, status and log: `~/.cache/pi-settlement-boundaries/final/stage2-verify/{command.json,status.json,log}`.
- Changed-line coverage (quality gate, `--base a7aef0517fbe893ba07ecd536f9a08801143171d`, `--coverage-scope changed-lines`, no mutation) of `src/tools/subagent-done.ts` with six focused suites (this ticket's, ticket 23's, both recovery suites, the auto-exit notification suite, `test/runtime/steer-survives-escape.test.ts`): exit 0, `GATE PASS`, 13/13 changed executable lines covered, no changed uncovered line. The report's `file_hashes` entry for `src/tools/subagent-done.ts` equals "Final source" above (`39e1c1ee…`). Command, status and log: `~/.cache/pi-settlement-boundaries/final/stage2-coverage/{command.json,status.json,log}`; report: `~/.cache/pi-settlement-boundaries/coverage-stage2/report.json`.
- Review: `~/.pi/artifacts/reviewer/operator-owned-recovery-stage2-review-20261105-121126.md`, APPROVE for tree `08acfcc3df58def08dd493eb05bf15e3e5766208` (the source guard, the regression suite and the evidence above), no material findings; it judged the original results of both checks above. The approval binds to that tree. The status closure of tickets 23 and 24 and this section were written after it and are not part of that review.

How the evidence tells the two recoveries apart: Pi's own retry and compact-and-retry are Pi's native recovery (a new `agent_start` and request with no `input` event; `session_before_compact`/`session_compact`), and they still run in an operator-owned run. The child extension's recovery is the `input{source:"extension", text:"continue"}` nudge, the 180 s overflow deadline and the forced close; after a takeover it stays off until `/auto-exit`.

Limits that remain: no live run with models of two families on this tree (the live recipe in `AGENTS.md`) and no new paid model calls. The real Pi TUI runs above use an offline scripted provider with the real 180 s deadlines and tmux, so they prove the lifecycle order only, not model behavior or other terminals. The "Not run" list above still applies: steer and settlement takeovers, permanent errors, tool-use boundary endings and `/auto-exit` have unit regressions only. Changed-line coverage is execution evidence, not proof of every branch order. No property-based test: the repository declares no property-testing library; the regressions use deterministic lifecycle sequences.
