# Deliberate mutations, each reverted after its run

## no dedup
src/runtime/attention-alerts.ts: `if (alerted.has(key) || remainingAttentionAlerts() === 0) continue;` -> `if (remainingAttentionAlerts() === 0) continue;`
test/runtime/attention-alerts.test.ts
```
ℹ pass 4
ℹ fail 4
✖ failing tests:
✖ alerts once when the same call failed 4 times in a row, listing the options, and wakes the parent (17.287881ms)
✖ alerts again for a new generation or another reason of the same child (5.903126ms)
✖ sends at most 8 alerts per task, says which is the last, and sends a held one in the next task (15.514729ms)
✖ records an alert without a turn after the user stopped the run with Escape, until the next run (127.103863ms)
```

## no alert budget
src/runtime/attention-alerts.ts: `if (alerted.has(key) || remainingAttentionAlerts() === 0) continue;` -> `if (alerted.has(key)) continue;`
test/runtime/attention-alerts.test.ts
```
ℹ pass 7
ℹ fail 1
✖ failing tests:
✖ sends at most 8 alerts per task, says which is the last, and sends a held one in the next task (15.220834ms)
```

## wake after Escape
src/runtime/attention-alerts.ts: `{ wake: !stoppedByEscape,` -> `{ wake: true,`
test/runtime/attention-alerts.test.ts
```
ℹ pass 7
ℹ fail 1
✖ failing tests:
✖ records an alert without a turn after the user stopped the run with Escape, until the next run (127.984364ms)
```

## alert a child a wait owns
src/runtime/attention-alerts.ts: `if (child.allowSteerDelivery === false) continue;` -> ``
test/runtime/attention-alerts.test.ts
```
ℹ pass 7
ℹ fail 1
✖ failing tests:
✖ never alerts on a run that is over, a stale state file, a verified run, or a child a wait owns (8.23285ms)
```

## failure alert at 3
src/runtime/child-attention.ts: `const SAME_FAILURE_ALERT = 4;` -> `const SAME_FAILURE_ALERT = 3;`
test/runtime/attention-alerts.test.ts
```
ℹ pass 7
ℹ fail 1
✖ failing tests:
✖ alerts once when the same call failed 4 times in a row, listing the options, and wakes the parent (14.304924ms)
```

## repeat alert at 4
src/runtime/child-attention.ts: `const SAME_RESULT_ALERT = 5;` -> `const SAME_RESULT_ALERT = 4;`
test/runtime/attention-alerts.test.ts
```
ℹ pass 7
ℹ fail 1
✖ failing tests:
✖ alerts when the same call and result repeat 5 times in a row, not 4 (3.558875ms)
```

## alert on a finished run
src/runtime/child-attention.ts: `if (!streak || !IN_RUN_STATES.has(state.state)) return undefined;` -> `if (!streak) return undefined;`
test/runtime/attention-alerts.test.ts
```
ℹ pass 7
ℹ fail 1
✖ failing tests:
✖ never alerts on a run that is over, a stale state file, a verified run, or a child a wait owns (4.509776ms)
```

## inactivity sign while a tool is open
src/runtime/child-attention.ts: `state.runningTools.length === 0 && quietMs > limitMs` -> `quietMs > limitMs`
test/runtime/child-stuck-signs.test.ts
```
ℹ pass 7
ℹ fail 1
✖ failing tests:
✖ leaves the open tool's age as information: no inactivity sign while a call runs (3.246401ms)
```

## high thinking scale 4x
src/runtime/child-attention.ts: `medium: 2, high: 5, xhigh: 10` -> `medium: 2, high: 4, xhigh: 10`
test/runtime/child-stuck-signs.test.ts
```
ℹ pass 7
ℹ fail 1
✖ failing tests:
✖ shows no activity past 60 s, scaled 2x, 5x and 10x for medium, high and xhigh thinking (4.116565ms)
```

## failure streak compares error text
src/session/child-call-streak.ts: `const outcome = call.isError ? "" : digest(call.resultText);` -> `const outcome = digest(call.resultText);`
test/session/child-call-streak.test.ts
```
ℹ pass 5
ℹ fail 1
✖ failing tests:
✖ counts the same call failing, whatever the error text, and a success ends the failure streak (7.788305ms)
```

## count script tools that ran nested calls
src/session/child-call-streak.ts: `if (argsDigest === undefined || nested || UNCOUNTED_TOOL_NAMES.has(call.name)) {` -> `if (argsDigest === undefined || UNCOUNTED_TOOL_NAMES.has(call.name)) {`
test/session/child-call-streak.test.ts
First run: survived (pass 6, fail 0). Cause: the test emitted the script's events in one write interval, so the throttled file still showed an older state. The test now advances one write interval before each event. Rerun:
```
ℹ pass 5
ℹ fail 1
✖ never counts a codemode script, its nested calls, or a call to the subagent tools
```

## run start counts as activity
src/session/child-state-recorder.ts: `touch("waiting-model", false);\n	});\n\n	pi.on("turn_start"` -> `touch("waiting-model");\n	});\n\n	pi.on("turn_start"`
test/session/child-call-streak.test.ts
```
ℹ pass 5
ℹ fail 1
✖ failing tests:
✖ is not reset by a nudge message, a run the nudge starts, or the model's text (6.973247ms)
```

