# Issue 17 live outcomes: a child report that comes in while a background parent ends its turn

Script: `scripts/test-e2e-live-report-mid-stream.mjs` (`npm run test:e2e-live-report-mid-stream`), verdicts from
`scripts/live-report-race-judge.mjs`, run 2026-11-04 from the branch `fix/comms-issue-17` with every inherited
`PI_SUBAGENT_*` variable unset, on the models the user named:

```bash
env $(env | grep -o '^PI_SUBAGENT_[A-Z_]*' | sed 's/^/-u /') PI_SUBAGENT_LIVE_MODEL=<ref> \
  [PI_SUBAGENT_LIVE_REPO=<baseline checkout>] OUT=<model>-<on|off>.jsonl node scripts/test-e2e-live-report-mid-stream.mjs
```

"on" loads this branch; "off" loads the baseline commit d71e28fd9 (`PI_SUBAGENT_LIVE_REPO` set to the unchanged checkout).
Scenario: a `pi -p` root launches `rm-coordinator` (background, auto-exit, `spawning: rm-kid`), which launches `rm-kid`
and then streams a 100-line list with no tool call; the kid answers at once, so its report comes in while the list
streams; the coordinator must answer it with `GOT RESULT: KID-DONE` and 15 more lines, and the root must get that answer.
`mixed-batch`: the launch shares its batch with a `read` call (default environment); `opt-out`: the launch alone with
`PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN=1`. A logging-only extension in each run's config extensions folder writes the
race log; a run entered the race only when the coordinator's log shows the kid's report start right after a reply with
no tool call and no `agent_end` in between (a report the durable hold delivers comes after an `agent_end`). Outcomes are
read from the root and coordinator session JSONL.

| Model | Code | Variant | Outcome | Report after the turn-ending reply | Answer after the report | Coordinator's end after the report |
| --- | --- | --- | --- | --- | --- | --- |
| `anthropic/claude-sonnet-5-5:high` | off | mixed-batch | lost | 4 ms | none | 2.57 s |
| `anthropic/claude-sonnet-5-5:high` | off | opt-out | lost | 5 ms | none | 1.68 s |
| `anthropic/claude-sonnet-5-5:high` | on | mixed-batch | answered | 3 ms | 2.96 s | 2.96 s |
| `anthropic/claude-sonnet-5-5:high` | on | opt-out | answered | 3 ms | 3.32 s | 3.32 s |
| `openai/gpt-6-luna:high` | off | mixed-batch | not-exercised | n/a | none | n/a |
| `openai/gpt-6-luna:high` | off | opt-out | lost | 3 ms | none | 1.35 s |
| `openai/gpt-6-luna:high` | on | mixed-batch | not-exercised | n/a | none | n/a |
| `openai/gpt-6-luna:high` | on | opt-out | answered | 3 ms | 6.40 s | 6.41 s |

Every "off" row that entered the race lost the report: the root received the coordinator's list as its "completed" result,
and the coordinator's session ends 1.35-2.57 s after the report with no answer, the reaper's signature (these runs log no
signals; the instrumented probe in `recheck/` shows the SIGTERM itself). Every "on" row that entered the race was
answered, 2.96-6.40 s after the report, and the root received `GOT RESULT: KID-DONE`.

The two `openai/gpt-6-luna:high` `mixed-batch` rows did not enter the race, so they decide nothing: the model batched the
launch with `subagent_status` (off) or `subagent_wait_answer` (on) instead of `read`, read the notes with `codemode` in the
next turn, and the kid's report came in at that tool boundary (`assistant_end` with a tool call right before
`report_start`). The mixed-batch shape is covered by the Sonnet rows and by the process test.

Per run: `live/<model>-<on|off>/rows.jsonl` (the script's lines), `output.txt`, and `sessions/<variant>-1/` (root,
coordinator and kid JSONL, and the race log).
