# Round 5 mutations

Each mutation was applied alone to `src/runtime/unsettled-run.ts` (round-5 source), the suites `test/runtime/unsettled-run.test.ts test/runtime/attention-alerts.test.ts test/runtime/attention-alerts-escape.test.ts test/runtime/message-receiver.test.ts test/runtime/message-receiver-delivery-state.test.ts` were run with `run-focused.sh`, and the file was restored.

New tests of round 5:

- real session: "starts no run after Escape when an earlier consumer's settle ran and an awaited settle handler sits before the alerts" (`test/runtime/attention-alerts-escape.test.ts`; the receiver's `trackDeliveryState` in an extension before the awaited settle handler, the alerts after it);
- recorder: "opens each consumer's gate only at that consumer's settle, with its latch already set" (`test/runtime/unsettled-run.test.ts`).

| Id | Mutation | Failing tests |
| --- | --- | --- |
| R5-M1 | One gate shared by every consumer: `trackUnsettledRun` replaces the consumer's slot with one process-wide object (the round-4 design) | real session: the two-consumer test (2 requests, expected 1); recorder: the two-consumer test ("the alerts stay gated until their own settle", false !== true). The single-consumer reload regressions still pass, as they should: a shared gate survives a reload too. |
| R5-M2 | The gate opens before the consumer's latch is set (the two statements of the settle handler swapped) | recorder: the two-consumer test (the callback saw the gate open). No real-session test can see this order: both statements run in one synchronous step, so no timer runs between them either way; the recorder test pins the documented order. |

Raw output:

```
R5-M1:
  ℹ pass 57  ℹ fail 2
  ✖ starts no run after Escape when an earlier consumer's settle ran and an awaited settle handler sits before the alerts
    AssertionError: no model request after the Escape  2 !== 1
  ✖ opens each consumer's gate only at that consumer's settle, with its latch already set
    AssertionError: the alerts stay gated until their own settle  false !== true
R5-M2:
  ℹ pass 58  ℹ fail 1
  ✖ opens each consumer's gate only at that consumer's settle, with its latch already set
    true !== false
```

## Round 6

| Id | Mutation | Failing tests |
| --- | --- | --- |
| R6-M1 | `src/runtime/unsettled-run.ts`: one gate per process again: the session key is a constant instead of `ctx.sessionManager.getSessionId()` | recorder: "keeps one session's gate when another session starts or settles in the same process" ("another session's start does not open the parent's gate"); `test/tools/child-messaging.test.ts`: 'sends to "parent"; a parent in a sync wait for this child reads it after the child finishes' ("Queued for parent: no receipt yet") |

Suites run: `test/runtime/unsettled-run.test.ts test/tools/child-messaging.test.ts test/runtime/attention-alerts-escape.test.ts test/runtime/message-receiver-delivery-state.test.ts`: pass 30, fail 2, as listed. The file was restored afterwards.
