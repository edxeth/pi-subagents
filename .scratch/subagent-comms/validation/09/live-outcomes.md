# Ticket 09 live outcomes

## (a) Deterministic `pi -p` child observed by the harness: `npm run test:e2e-live-observe-child`

The harness launches `pi -p` with the child extension (`src/tools/subagent-done.ts`) and a fixture tool `long_command` that blocks until the harness writes a release file. While the call runs, it reads `<session>.state` and computes the roster line, the status digest and the steps view with `src/runtime/child-observation.ts` (the modules `subagent_status` uses). Then it releases the call and waits for the child's exit. Each run does two cases: observation on, and off (`PI_SUBAGENT_DISABLE_OBSERVATION=1`).

| Model | Case | Result |
| --- | --- | --- |
| zai/glm-5.3:max | on | PASS: roster `running tools 1s · long_command 1s · ctx 1%`; status `running: long_command {"command":"npm test -- --grep observation"} · 1s`; steps end with `tool long_command … → running`; exit code 0; final state `exited` |
| zai/glm-5.3:max | off | PASS: no state file; roster `state unknown`; steps still read the transcript (`→ no result yet`); exit code 0 |
| anthropic/claude-opus-5-5:high | on | PASS (same assertions); exit code 0 |
| anthropic/claude-opus-5-5:high | off | PASS (same assertions); exit code 0 |

Full outputs: `live-observe-child-glm.json`, `live-observe-child-opus.json`. Child session excerpt (GLM, both cases; thinking dropped): `live-observe-child-glm-session-excerpt.txt`. In both child sessions: user prompt, one assistant `long_command` call, its result `command finished: 0 failures`, final reply `DONE`. The child exited on its own after the release in every case, so the throttle timer keeps no `pi -p` child alive.

In this split the harness is the parent, so there is no parent session JSONL; the parent side of the tool (header, budgets, polling guard) is covered by `test/tools/subagent-status-tool.test.ts`. The scenario with a real parent session is (b).

## (b) Herdr TUI scenario: `npm run test:live-herdr-observe-child`

Written and registered; NOT run by the worker (headed TUI scenario). For the orchestrator to run after the merge:

```
PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1 PI_SUBAGENT_LIVE_MODEL=<ref> npm run test:live-herdr-observe-child
```

An interactive parent in a Herdr pane launches an async interactive auto-exit child that runs `long_command`, calls `subagent_status` on it while the call runs, then the harness releases the call. Checked from both session JSONL files: the parent's `subagent_status` result has the runtime header and names the running call; the child session has the `long_command` result; the parent session receives `subagent_result`.
