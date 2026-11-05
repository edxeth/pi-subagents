# Ticket 22 evidence

Baseline tree: `e0b68a5f6755984e26e8ad81910b6f3fabef2db9` (live main `d15e32185` plus the approved ticket 18/19 patch). All runs: inherited `PI_SUBAGENT_*` unset, `TMPDIR=$HOME/.cache/issue17-followups/wrapup-tmp`, no model calls (offline scripted provider).

## Regression suite

Command (from the checkout):

```
env $(env | grep -o '^PI_SUBAGENT_[A-Z_]*' | sed 's/^/-u /') TMPDIR=$HOME/.cache/issue17-followups/wrapup-tmp node --test test/runtime/timeout-wrap-up-lingering-report.test.ts
```

- `red.txt`: the final test file against the baseline `src/runtime/background-watch.ts`. The two new cases fail for the intended reason: `the continuation was signalled while it started` (actual `['SIGTERM']`), and `the continuation was signalled 3988 ms before its hard deadline`. The existing case passes.
- `green.txt`: the same file after the change, 3/3 pass.

The startup case does not depend on machine load: the continuation writes nothing until the test creates a gate file, and the test opens the gate only after the watcher has probed the continuation's process group five times (one probe per poll; the old reaper fired on the second or third).

- `mutation-off-by-one.txt`: a deliberate off-by-one boundary (`getEntryCount(...) - 1`, which lets the interrupted generation's last entry back in) fails both new cases with the same messages; the mutation was reverted.

## Real Pi second generation

Probe: `real-pi-probe-probe.test.ts.txt` (with `real-pi-probe-{observer,slow-load,reply-provider}.mjs.txt`), adapted from the reviewer's `/home/devkit/.cache/opus-review-issue17/real/probe-current-slow.test.ts` to this checkout. Real watcher, real `restartSubagentForTimeoutWrapUp`, real `pi -p` continuation with the child extension, an offline provider and a 1 s blocking load-time extension; the first-generation transcript is the reviewer's real-Pi transcript, whose last message is `GEN1: got the report from A; waiting for B.`. Runnable copy: `/home/devkit/.cache/issue17-followups/wrapup-probe/probe.test.ts`.

- `real-pi-probe-baseline.txt`: 3/3 runs SIGTERMed at 2.0-3.0 s after the restart, before the continuation reached `session_start` (its observer had loaded at 2.6-2.7 s); the result is the reap notice plus the GEN1 text, status failed.
- `real-pi-probe-fixed.txt`: 3/3 runs got no signal and returned `GEN2 WRAP-UP REPORT`, `completed`, exit 0. The continuation reached `session_start` 3.1-3.2 s after spawn, later than the baseline's reap.

## Related suites after the change

`related-suites.txt`: background-watch-settlement, background-watch-timeout, background-exit-summary, timeout-wrap-up, timeout-wrap-up-failed-spawn, terminal-outcome-precedence, background-watch-zombie-group, background-watch-shutdown-deadline, background-watch-kill-error, durable-turn-process: 121/121 pass.
