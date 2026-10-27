# Round 3 mutations

Each mutation was applied alone to `src/runtime/attention-alerts.ts` (round-3 tree, before the merge), the two alert suites were run with `run-focused.sh`, and the file was restored. The escape suite already had the "the alert started no turn" request count in the slow-settle tests for the M1 and M3 reruns (second block); the first block's M1 escape result predates that assertion.

| Id | Mutation | Failing tests |
| --- | --- | --- |
| M1 | The poll ignores the run-active gate (`runActive`) | unit: "holds an alert from the start of a run until this extension sees it settle…", "leaves an alert held at shutdown uncharged…"; real session: "…manual compaction … settle handler waits (before the alerts)" (4 requests, expected 2: a wake after the stop) |
| M2 | `agent_before_settle` returns only its own drafts | unit: "wakes an idle parent with one alert at a time…" (earlier drafts first) |
| M3 | The poll sends while busy (no idle check, no run-active gate) | unit: 2 tests; real session: 7 tests, including both busy-injection tests (the alert sat in Pi's steer queue) and the Escape, rpc and print abort tests |
| M4 | No confirmation of injected alerts at the settle | unit: "records an injected alert at the settle when the boundary dropped it…" |
| M5 | `continue: true` after any outcome | unit: "records alerts without continuing a run that ended in an error" |
| M6 | No recording at the aborted settle (the poll still records later) | real session: "Escape and then /compact…" (0 recorded before the compaction), "…manual compaction … (before the alerts)" |
| M7 | Wake sends ignore the Escape stop | unit: the Escape latch and reload latch tests; real session: "records an alert due after Escape stopped the run without a turn…" |

Raw output:

```
M1 poll ignores the run-active gate:
  [attention-alerts] ✖ holds an alert from the start of a run until this extension sees it settle, even when Pi reports idle earlier (4.30995ms)
  ℹ fail 2
  ✖ leaves an alert held at shutdown uncharged and unsent; the next session gets it as a wake (2.32532ms)
  ✖ needs-attention alerts to the direct parent (2702.988337ms)
  [attention-alerts-escape] ℹ fail 0
M2 before_settle replaces earlier drafts:
  [attention-alerts] ℹ fail 1
  ✖ needs-attention alerts to the direct parent (2700.704228ms)
  ✖ wakes an idle parent with one alert at a time; the run it starts gets the others before it settles (5.788086ms)
  [attention-alerts-escape] ℹ fail 0
M3 poll sends while busy (steer):
  [attention-alerts] ✖ holds an alert from the start of a run until this extension sees it settle, even when Pi reports idle earlier (4.196945ms)
  ℹ fail 2
  ✖ leaves an alert held at shutdown uncharged and unsent; the next session gets it as a wake (2.391041ms)
  ✖ needs-attention alerts to the direct parent (2702.979536ms)
  [attention-alerts-escape] ℹ fail 0
M4 no confirmation of injected alerts:
  [attention-alerts] ℹ fail 1
  ✖ needs-attention alerts to the direct parent (2702.004607ms)
  ✖ records an injected alert at the settle when the boundary dropped it, never one the session recorded (5.294024ms)
  [attention-alerts-escape] ℹ fail 0
M5 always continue:
  [attention-alerts] ℹ fail 1
  ✖ needs-attention alerts to the direct parent (2701.120749ms)
  ✖ records alerts without continuing a run that ended in an error (3.343546ms)
  [attention-alerts-escape] ℹ fail 0
M6 no record at the aborted settle:
  [attention-alerts] ℹ fail 0
  [attention-alerts-escape] ℹ fail 2
  ✖ needs-attention alerts at Pi's real boundaries (3638.682106ms)
  ✖ records an alert once when a manual compaction stops a busy run while another extension's settle handler waits (before the alerts) (521.61957ms)
  ✖ records an alert once when Escape and then /compact stop a busy run, also after the next run (281.114218ms)
M7 wake sends ignore the Escape stop:
  [attention-alerts] ℹ fail 2
  ✖ keeps the Escape stop across /reload: the next extension instance wakes no one until the next run (3.943629ms)
  ✖ needs-attention alerts to the direct parent (2702.03461ms)
  ✖ records an alert without a turn after the user stopped the run with Escape, until the next run (11.105229ms)
  [attention-alerts-escape] ℹ fail 1
  ✖ needs-attention alerts at Pi's real boundaries (4089.535397ms)
  ✖ records an alert due after Escape stopped the run without a turn, and wakes again from the next run on (111.537268ms)
green:
  ℹ fail 0
M1 poll ignores the run-active gate:
  actual: 4,
      expected: 2,
  ✖ failing tests:
  ℹ fail 1
  ✖ needs-attention alerts at Pi's real boundaries (4156.222649ms)
  ✖ records an alert once when a manual compaction stops a busy run while another extension's settle handler waits (before the alerts) (999.121972ms)
M3 poll sends while busy (no idle checks):
  actual: 0,
      actual: true,
      expected: 1,
      expected: false,
  ✖ failing tests:
  ℹ fail 9
  ✖ injects an alert due while the run is busy once before the run settles, and the run continues to read it (194.832397ms)
  ✖ injects the alerts of two children due while the run is busy once each, in order, with one continuation (123.590471ms)
  ✖ needs-attention alerts at Pi's real boundaries (2699.891076ms)
  ✖ records an alert due when a print abort stops a busy run once at the settle, and never again (188.735957ms)
  ✖ records an alert due when a rpc abort stops a busy run once at the settle, and never again (187.437176ms)
  ✖ records an alert due when Escape stops a busy run at the settle, without a turn and charged once (197.470679ms)
```
