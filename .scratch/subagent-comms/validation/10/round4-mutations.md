# Round 4 mutations

Each mutation was applied alone to the round-4 source (after the merge of feat/comms 270619e1d), the named suites were run with `run-focused.sh`, and the file was restored (`git diff` clean for the mutated file afterwards). The new regressions are:

- real session, alerts: "starts no run when /reload comes while an earlier settle handler of an Escaped run waits" (`test/runtime/attention-alerts-escape.test.ts`);
- real session, receiver: "records a request that arrives while an earlier settle handler of an Escaped run waits[, across a /reload], without a model request" (`test/runtime/message-receiver-delivery-state.test.ts`);
- recorder: `test/runtime/unsettled-run.test.ts`.

| Id | Mutation | Failing tests |
| --- | --- | --- |
| R4-M1 | `src/runtime/unsettled-run.ts`: the unsettled state per runtime (a local object) instead of the shared slot, reset at every session start (the round-3 `runActive` behavior, for both consumers) | real session: the alerts reload test (2 requests, expected 1) and the receiver reload test (2 requests, expected 1); the receiver test without a reload still passes, as it should (the per-runtime state covers it) |
| R4-M2 | `src/runtime/attention-alerts.ts`: no fence in `agent_settled` (the replaced runtime acts after its shutdown) | real session: the alerts reload test (`[undefined, "c1"]`, expected `["c1"]`: the replaced runtime touched its invalid context and recorded "Needs-attention alerts stopped for this session") |
| R4-M3 | `src/runtime/receiver-delivery-state.ts`: an unsettled run with `isIdle()` true counts as idle | real session: both receiver tests, with and without a reload (2 requests, expected 1) |
| R4-M4 | `src/runtime/attention-alerts.ts`: the poll ignores `unsettled()` | real session: the alerts reload test and "…manual compaction … settle handler waits (before the alerts)" (4 requests, expected 2); unit: "holds an alert from the start of a run…", "leaves an alert held at shutdown…" |
| R4-M5 | `src/runtime/unsettled-run.ts`: a session start other than a reload does not clear the slot | recorder: "starts settled in a session that is not a reload"; unit: "leaves an alert held at shutdown uncharged and unsent; the next session gets it as a wake" |

Raw output (failing lines and counts):

```
R4-M1 (alerts, escape, receiver delivery-state, receiver suites):
  ℹ pass 53  ℹ fail 2
  ✖ starts no run when /reload comes while an earlier settle handler of an Escaped run waits   2 !== 1
  ✖ records a request that arrives while an earlier settle handler of an Escaped run waits, across a /reload, without a model request   2 !== 1
R4-M2 (alert suites):
  ℹ pass 27  ℹ fail 1
  ✖ starts no run when /reload comes while an earlier settle handler of an Escaped run waits
    AssertionError: recorded once, without a turn  actual [ undefined, 'c1' ]  expected [ 'c1' ]
R4-M3 (receiver suites):
  ℹ pass 25  ℹ fail 2
  ✖ records a request that arrives while an earlier settle handler of an Escaped run waits, without a model request   2 !== 1
  ✖ records a request that arrives while an earlier settle handler of an Escaped run waits, across a /reload, without a model request   2 !== 1
R4-M4 (alert suites):
  ℹ pass 24  ℹ fail 4
  ✖ starts no run when /reload comes while an earlier settle handler of an Escaped run waits   2 !== 1
  ✖ records an alert once when a manual compaction stops a busy run while another extension's settle handler waits (before the alerts)   4 !== 2
  ✖ holds an alert from the start of a run until this extension sees it settle, even when Pi reports idle earlier   1 !== 0
  ✖ leaves an alert held at shutdown uncharged and unsent; the next session gets it as a wake   1 !== 0
R4-M5 (unsettled-run, receiver delivery-state, alert suites):
  ℹ pass 37  ℹ fail 2
  ✖ leaves an alert held at shutdown uncharged and unsent; the next session gets it as a wake
  ✖ starts settled in a session that is not a reload
```
