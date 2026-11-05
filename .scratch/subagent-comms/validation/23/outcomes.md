# Ticket 23 evidence

Baseline: commit `cc0b3ac26389aa3bda3ab249dbe837c8641fe1cf` (tree `fb3c01cf15ce7c8ea9123241cf17f22aa888cf8f`). Pi 1.4.0 from the checkout's `node_modules` (`bun install --frozen-lockfile`). All runs: every inherited `PI_SUBAGENT_*` unset, `TMPDIR` under `~/.cache/pi-settlement-boundaries/compaction-fix`, no model calls (offline scripted provider). Runnable copies outside the checkout: `~/.cache/pi-settlement-boundaries/compaction-fix/`.

The sections from "Focused suites" to "Fast checks on the final tree" are the implementing worker's evidence. The worker ran no full suite, `npm run verify` or coverage; the parent ran them later on the combined stage 1 tree (last section).

Final source (sha256): `src/tools/pi-native-recovery.ts` `dfa5be2c459ad1159b7a9768164a6587df79e0d7b8f41d8c8f7ff70568b1d296`, `src/tools/subagent-done.ts` `a602aa2602e445393cd353757ad6574775f95759bbdcd4e6ba249b165a49c13b`.

## Focused suites

Command (`run-focused.sh.txt`; argument 1 is the checkout):

```
env $(env | grep -o '^PI_SUBAGENT_[A-Z_]*' | sed 's/^/-u /') TMPDIR=$HOME/.cache/pi-settlement-boundaries/compaction-fix/tmp \
  node --test test/tools/subagent-done-compaction-takeover.test.ts test/tools/subagent-done-recovery.test.ts test/tools/subagent-done-recovery-supersede.test.ts
```

- `red.txt`: the final tests against the baseline `src/tools/pi-native-recovery.ts` and `src/tools/subagent-done.ts` (restored from `cc0b3ac` for the run): 38 pass, 6 fail. The five pane cases fail because the abort closes the pane (`the pane stays open`: one shutdown) or, for the already-aborted signal, because no takeover status appears (the old listener never fires on a signal that is already aborted). The `pi -p` already-aborted case fails with no verdict (ENOENT on the `.exit` file): the baseline failed it only at the 180 s window. The two guard cases, the retargeted `pi -p` test and the strengthened stale and non-retried cases pass on the baseline, as they must.
- `green.txt`: the same command on the final source: 44/44 pass.

## Mutations (each reverted after its run)

Each `mutation-*.txt` holds the mutation diff against the final source and the focused run.

| Mutation | Result |
| --- | --- |
| M1: no `isInteractive` check (a `pi -p` child takes over too) | 2 fail: the retargeted "(pi -p)" test and the `pi -p` already-aborted case |
| M2: no already-aborted branch (listener only) | 2 fail: the pane and `pi -p` already-aborted cases |
| M3: no token guard in the abort handler | 2 fail: the shutdown-first case and the strengthened stale-abort case (only its new "no takeover status" assertion catches it: the takeover does not shut down) |
| M4: takeover does not cancel the provider-error recovery | survives, 44/44. Equivalent: the two recoveries are never pending together. `agent_end` cancels the provider-error recovery just before `defer()`, and every path that arms the provider-error recovery cancels the native one first, so the call is a no-op today. It is kept because the approved contract cancels both recovery owners, as the other takeover branches do. |
| M5: takeover does not call the latch | 4 fail: no takeover status, and `/auto-exit` has nothing to re-arm |

## Real Pi TUI on the final source

Harness: `tui/run-tui.mjs.txt` with `tui/observer.mjs.txt` and `tui/provider.mjs.txt`, a copy of the validator's harness (`~/.cache/pi-settlement-boundaries/compaction-escape/run-tui.mjs`, left unchanged). Changes (`tui/run-tui-changes-from-validator-harness.diff.txt`): `REPO` and `SRC` are required, `FOLLOWUP=0` skips the operator follow-up, the final key is sent also without a follow-up, and the meaningless `keyOffsetMs` is gone. Keys are tmux key names; no run sends a signal. Each run: a private tmux server, `pi --offline --no-extensions -e <SRC>/src/tools/subagent-done.ts` with the observer and provider extensions, `PI_SUBAGENT_SURFACE` set (a pane), the first prompt overflows, Pi starts its overflow compaction (willRetry), and the provider holds the summary request until its signal aborts (`CASE=escape`), fails it after 1.5 s (`CASE=fail`) or answers it (`CASE=ok`). Command form:

```
cd ~/.cache/pi-settlement-boundaries/compaction-fix/tui && env $(env | grep -o '^PI_[A-Z_]*' | sed 's/^/-u /') TMPDIR=$PWD/tmp \
  REPO=<checkout> SRC=<checkout> CASE=escape KEY=Escape WAIT_MS=8000 FOLLOWUP=0 FINAL_KEY=C-d node run-tui.mjs <label>
```

| Run (`tui/<label>/result.json`) | Settings | Result |
| --- | --- | --- |
| `final-escape-followup-quit` | escape, Escape, follow-up, then C-d | Escape at the held summary: `compaction_signal_abort`, `session_compact_failed{aborted:true}`, `agent_settled{aborted:false}`; no verdict, pane alive 8 s later. Screen (`screen-after-key.txt`): "Warning: Auto-exit disabled — close manually or /auto-exit to re-enable", "Auto-compaction cancelled", and the same status in the footer. The follow-up runs (request 3) and the pane stays open; C-d writes `done`. |
| `final-escape-quit-no-followup` | escape, Escape, no follow-up, then C-d | Same takeover; no verdict and pane alive 8 s after Escape; C-d writes `error` with the overflow message (`prompt is too long: 250000 tokens > 200000 maximum`). |
| `final-success` | ok, no key | Compaction succeeds, Pi retries, the run settles: `done`, pane closed. Native retry unaffected. |
| `final-provider-failure` | fail, no key, 190 s window | `session_compact_failed{aborted:false, errorMessage: "Context overflow recovery failed: …"}`, no takeover; `error` verdict and shutdown 180.1 s after `session_before_compact`. |
| `final-provider-failure-r2` | same, rerun with the final source hashes recorded (`src-sha256.txt`) | same result: `error` and shutdown 180.06 s after `session_before_compact`. The first run overlapped the restore of the mutation runs (Pi had loaded the extension before), so this rerun is the clean one. |
| `final-shutdown-first-C-d` | escape, C-d during compaction | `session_shutdown{quit}` (writes `error` from the pending overflow) before `compaction_signal_abort`; the abort changes nothing; pane closed with `error`. |
| `baseline-escape-quit-no-followup` | baseline `cc0b3ac` src (`git archive`), same as the no-follow-up run | the old behavior: `error` written at `compaction_signal_abort`, pane closed 60 ms after settlement. |

Not run: a real already-aborted signal at `session_before_compact` (it needs another extension with an async `session_before_compact` handler and an Escape inside it; unit-tested only), a real SIGTERM during compaction, other terminals than tmux, a split-turn double summary.

## Fast checks on the final tree

`fast-checks.txt`: `npm run typecheck`, `lint`, `format:check`, `check:dead-code`, `size`, all exit 0. The worker did not run the full suite, `npm run verify` or coverage; see the next section for the parent's runs.

## Final combined stage 1 checks and review

Tree `4cdab3d65fd71652cc3a2a36a6cb34eab5f64eec` (`~/.pi/agent/agents/tools/review/tree-id.sh`): this ticket and the deferred-report regression (`../deferred-report-invariant/outcomes.md`) on base `cc0b3ac`. The source hashes equal "Final source" above (`file_hashes` in the coverage report). The parent ran each check once, in its checkout, through `~/.cache/pi-settlement-boundaries/wt.sh` (it changes to the checkout, unsets inherited `PI_SUBAGENT_*` and sets a home-disk `TMPDIR`). The exact commands are in `command.json` of each run directory.

- `npm run verify` (typecheck, lint, format:check, check:dead-code, size, full test suite): exit 0; 3664 tests, 3659 pass, 0 fail, 0 cancelled, 5 skipped. The full suite runs the ticket 23 suite ("subagent-done.ts aborted overflow compaction (ticket 23)") and, in the same test process, the deferred-report regression in `test/runtime/steer-survives-escape.test.ts` with its SDK fixture `test/support/coordinator-child-session.ts`. Log: `~/.cache/pi-settlement-boundaries/final/stage1-verify/log`.
- Changed-line coverage (quality gate, `--coverage-scope changed-lines`, no mutation) of `src/tools/pi-native-recovery.ts` and `src/tools/subagent-done.ts` with five focused suites: `GATE PASS`, 47/47 changed executable lines covered, both files measured. Partial branches only on unchanged lines (`pi-native-recovery.ts` 67, `subagent-done.ts` 356 and 360). Log: `~/.cache/pi-settlement-boundaries/final/stage1-coverage/log`; report: `~/.cache/pi-settlement-boundaries/coverage-stage1/report.json`.
- Review: `~/.pi/artifacts/reviewer/compaction-stage1-review-20261105-102709.md`, APPROVE for the full 48-file diff of that tree, no material findings.

Limits that remain: no live run with models of two families on this tree (the live recipe in `AGENTS.md`); earlier smoke runs with real models belong to the baseline. The interruption path is proven by the real Pi TUI runs above with an offline scripted provider only, so they say nothing about model behavior. The "Not run" list above still applies. The later operator-run recovery repair (ticket 23, "Out of scope") is not part of this tree.
