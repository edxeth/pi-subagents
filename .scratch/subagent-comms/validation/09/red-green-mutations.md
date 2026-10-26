# Red evidence: deliberate local mutations (each reverted)

## recorder keeps thinking text
file: src/session/child-state-recorder.ts; test: test/session/child-state-recorder.test.ts
First run: the mutant SURVIVED (the thinking line was sliced off with the oldest output lines). The test was strengthened (thinking block placed after the text) and the mutation re-run:
```
✖ child state file for observation (1609.767761ms)
ℹ pass 11
ℹ fail 1
✖ shows a long streaming reply as streaming, and records the reply's text lines without thinking (18.092816ms)
```
After revert: ℹ pass 12; ℹ fail 0

## pending write timer not unref'd
file: src/session/child-state-recorder.ts; test: test/session/child-state-recorder.test.ts
```
✖ child state file for observation (760.39043ms)
ℹ pass 11
ℹ fail 1
✖ throttles writes and flushes the latest state once the interval has passed (3.842366ms)
```

## shutdown keeps pending timer
file: src/session/child-state-recorder.ts; test: test/session/child-state-recorder.test.ts
```
✖ child state file for observation (1507.448831ms)
ℹ pass 11
ℹ fail 1
✖ writes the final state at shutdown and leaves no pending write behind (712.334634ms)
```

## steps ignore the operator branch move
file: src/session/session-steps.ts; test: test/session/session-steps.test.ts
```
✖ steps along the child's active branch (38.41751ms)
ℹ pass 9
ℹ fail 1
✖ follows an operator branch move the session file does not show yet, until a newer entry exists (3.741374ms)
```

## steps include thinking blocks
file: src/session/session-steps.ts; test: test/session/session-steps.test.ts
```
✖ steps along the child's active branch (41.007676ms)
ℹ pass 9
ℹ fail 1
✖ drops thinking blocks and system messages, and previews a failed call's error (4.772663ms)
```

## polling guard never stops
file: src/runtime/observation-ledger.ts; test: test/tools/subagent-status-tool.test.ts
```
✖ subagent_status (112.844582ms)
ℹ pass 8
ℹ fail 1
✖ ends the turn on the third unchanged status of one target in one turn (6.918004ms)
```

## observation output never charged
file: src/runtime/observation-ledger.ts; test: test/tools/subagent-status-tool.test.ts
```
✖ subagent_status (200.173104ms)
ℹ pass 8
ℹ fail 1
✖ returns only roster lines once 32 KiB of observation output was spent in the task (132.257904ms)
```

## extension prompts start a task
file: src/tools/subagent-status-tool.ts; test: test/tools/subagent-status-tool.test.ts
```
✖ subagent_status (122.642387ms)
ℹ pass 8
ℹ fail 1
✖ returns only roster lines once 32 KiB of observation output was spent in the task (53.931476ms)
```

## status digest has no size cap
file: src/runtime/child-observation.ts; test: test/runtime/child-observation.test.ts
```
✖ status digest (13.545605ms)
ℹ pass 12
ℹ fail 1
✖ stays within about 1 KB by keeping fewer output lines (2.936932ms)
```

## dead writer not marked stale
file: src/runtime/child-observation.ts; test: test/runtime/child-observation.test.ts
```
✖ status digest (12.117123ms)
ℹ pass 12
ℹ fail 1
✖ marks a state file from an earlier run, or from a process that died without an exit, as stale (2.569352ms)
```

