# Ticket 10 live outcomes (2026-10-26)

Command: `PI_SUBAGENT_LIVE_MODEL=<ref> npm run test:e2e-live-stuck-alert` (run as `node scripts/test-e2e-live-stuck-alert.mjs` with every `PI_SUBAGENT_*`, `PI_DENY_*` and `PI_ORCHESTRATOR_*` variable of the worker session unset).

Scenario: the harness is the parent. It launches a `pi -p` child under the child extension (`src/tools/subagent-done.ts`) with a fixture tool `flaky_probe` that always throws ("probe failed: service unavailable (attempt N)", so the error text changes on every call) and a task that tells the model to retry the same call up to 6 times. While the child runs, the harness registers it as a running direct child and runs `sendDueAttentionAlerts` (the pass the parent's 2 s poll runs) every 250 ms against the child's state file. Case "on": observation on. Case "off": `PI_SUBAGENT_DISABLE_OBSERVATION=1`.

Child session JSONL was read for each case (the trail is in `sessionExcerpt` of each JSON file; the temp root is removed after the run).

| Model | Case | Child exit | flaky_probe calls (failing in a row at the end) | Streaks the state file showed | Alerts | Roster line at 3 failures |
| --- | --- | --- | --- | --- | --- | --- |
| zai/glm-5.3:max | on | 0 | 6 (6) | same-failure 1..6, each while `waiting-model` | 1: same-failure, count 4, at 16.8 s, `triggerTurn: true, deliverAs: steer` | `prober-on [on] (worker) · waiting for the model 1s · ctx 1% · background, failing 3x: flaky_probe` |
| zai/glm-5.3:max | off | 0 | 6 (6) | none (no state file) | 0 | none |
| anthropic/claude-opus-5-5:high | on | 0 | 6 (6) | same-failure 1..6, each while `waiting-model` | 1: same-failure, count 4, at 11.6 s | `prober-on [on] (worker) · waiting for the model 0s · ctx 1% · background, failing 3x: flaky_probe` |
| anthropic/claude-opus-5-5:high | off | 0 | 6 (6) | none (no state file) | 0 | none |

Both models answered "GAVE UP" and exited with code 0. The final state file recorded `exited` with `callStreak` same-failure count 6, equal to the failing calls in a row in the session JSONL; the error text differed on every call, so the counter ignored it as specified. Exactly one alert per run: the passes after count 4 (counts 5 and 6) sent nothing more.

Files: `live-stuck-alert-glm.json`, `live-stuck-alert-opus.json`.

Not run here: `scripts/test-live-herdr-stuck-alert.mjs` (`npm run test:live-herdr-stuck-alert`, needs `PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1`), the headed scenario with a real TUI parent that receives the alert as a wake and the child's result afterwards. It is for the orchestrator after the merge.

After merging feat/comms f15d70633 (ticket 03, the child-side inbox receiver), zai/glm-5.3:max was run again: on: exit 0, 6 failing flaky_probe calls in a row, 1 alert at count 4; off: exit 0, 6 failing calls, no state file, 0 alerts (`live-stuck-alert-glm-after-merge.json`).
