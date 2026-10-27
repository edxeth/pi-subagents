# Ticket 05: which mechanism owns a claimed letter

Decision: option (b). The inbox `claimed/` folder plus a structured record check is the only survival mechanism. The receiver sends letters with plain `pi.sendMessage`, never through `sendSteerSurvivingEscape` (ticket 02).

Evidence (Pi 1.4.0 `dist/core/agent-session.js`, `modes/interactive/interactive-mode.js`, `pi-agent-core/dist/agent.js`; the functions named below are byte-identical in the 1.2.0 devDependency):

- The 02 adapter is installed only in the main extension (`watchEscapeForSteers(pi)` in `src/subagents.ts`), keyed by that extension's `pi`. A child's receiver lives in the child extension graph (`src/tools/subagent-done.ts`), which may run without the main extension, and gets its own `pi`. So (a) would not protect children at all without a second install.
- The 02 adapter keeps steers in memory per runtime. A crash loses them, so `claimed/` plus a record check is needed in any case. With (a), the receiver cannot see which letters the adapter still holds, so a re-show at settle could not tell "in the adapter" from "lost"; the two together duplicate.
- `_emitAgentSettled` sets `_isAgentRunActive = false` before the handlers run: a `triggerTurn: false` send there appends at once, and a `triggerTurn: true` send is deferred until every `agent_settled` handler has run (`_deferredSettledActions`).
- `_startRun` flushes `_pendingCustomMessages` in its `finally`, before `agent_settled`, also for an aborted run.
- A run settles normally only with an empty queue (`_handlePostAgentRun` and `_runBeforeSettleBoundary` continue while `agent.hasQueuedMessages()`).
- In the TUI every run abort clears the queues first (`abortHandler` and Escape both call `restoreQueuedMessagesToEditor({ abort: true })`). RPC `abort` and print-mode aborts keep the queue; the agent loop drains a kept steer at the next run's start (`agent-loop.js` `getSteeringMessages`).
- `runAgentLoop` emits `message_start`/`message_end` for the run's starting messages right after `agent_start`, also when the run is aborted then. So a wake's letter is recorded by its own run.
- `SessionManager._persist` writes nothing to the file until the session has a user or assistant message, so the "is it held" check reads the session in memory (`letterIdsInSession`). Deletion still waits for the file (`createRecordedLetterScanner`).
- `/reload` in the TUI is refused while streaming or compacting (`handleReloadCommand`).

Rules that follow (`src/runtime/claimed-letter-recovery.ts`, `src/runtime/receiver-delivery-state.ts`):

1. A steer goes only into a live agent loop (`ctx.signal` exists and is not aborted); otherwise the letter waits in the inbox. Then Escape can never leave a letter in Pi's queue while it is also shown again.
2. Each shown letter has a due run: the current run for a steer, a quiet append or a cutoff entry; the next run for a wake.
3. At `agent_settled`, a due letter that the session does not hold is shown again: `triggerTurn: false` after an aborted run in the TUI, a normal send after a normal settle. Outside the TUI an aborted settle moves the due run on by one.
4. At consumer start, each claimed letter that this process does not track is shown again without a turn when the session does not hold it, after the intake rules (sender, message-from, size). It gets no budget charge and no receipt.
5. New stop rule: the receiver stops checking a letter when the session file records it (the letter is deleted), or, in a session without a file, once the session holds it.

Reload gap of ticket 10: `receiver-delivery-state.ts` keeps `running` per runtime. Pi refuses `/reload` while a run is active, so a reload during an aborted run's settle cannot happen from the TUI. The tests here do not depend on ticket 10.

Correction (review round 1, 2026-10-27): the sentence above is wrong. Pi marks the run inactive before it awaits the `agent_settled` handlers, and the TUI refuses `/reload` only while Pi streams or compacts, so a reload can land while an earlier extension's settle handler waits. Ticket 10's unsettled-run gate covers the delivery state across such a reload. The recovery covers it at the reload shutdown (`claimed-letter-recovery.ts`, `reloading`), and the receiver's settle handler does nothing once its runtime has shut down. Regressions: `test/runtime/claimed-letter-recovery.test.ts`, the "Escape, then a /reload" cases and the deferred-wake case.
