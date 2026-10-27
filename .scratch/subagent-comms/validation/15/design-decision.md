# Ticket 15 design decision: the durable turn

## Evidence (Pi 1.4.0, `dist/` of the installed package)

- `modes/print-mode.js`: `runPrintMode` awaits `session.prompt()` for each message, then disposes the runtime and returns. SIGTERM/SIGHUP run `killTrackedDetachedChildren()`, `disposeRuntime()` (which emits `session_shutdown` reason `quit`, `core/agent-session-runtime.js` `dispose`), then `process.exit(143|129)`.
- `core/agent-session.js` `_startRun`: after the agent loop ends it calls `_runBeforeSettleBoundary()`; when that returns true it calls `agent.continue()` and loops. The boundary returns `result.continue || this.agent.hasQueuedMessages()`.
- `isStreaming` is `_isAgentRunActive`, true through the boundary, so `sendCustomMessage` with `triggerTurn: true` during the boundary is `agent.steer(...)`; `pi-agent-core` `Agent.continue()` drains queued steers when the last message is the assistant's.
- `emitBoundary` (`core/extensions/runner.js`) awaits handlers in load order; a handler's `continue` overrides earlier ones only when set.
- `agent_settled` alternative: `triggerTurn` sends during it are deferred to `_deferredSettledActions` and each starts a new nested run; rejected (nesting per wake, and other extensions' settle handlers would wait behind the hold).
- `ctx.hasPendingMessages()` counts only user-text steers, not custom messages, so the hold cannot poll Pi's queue; it uses explicit wakes instead.

## Mechanism

`src/runtime/durable-turn.ts`, registered by the main extension (`src/subagents.ts`): an `agent_before_settle` handler that, in print or JSON mode and unless `PI_SUBAGENT_DISABLE_DURABLE_TURN=1`, awaits while `reportingChildren() > 0` (running children of this process whose report is steered: not owned by a waiting tool call, not a verified fan-out). It returns `undefined`, so Pi continues the run exactly when a steer was queued.

Exit conditions of the hold:
1. a steer was queued: `wakeDurableTurn()` from the parent sink (`parent-delivery.ts`, every child report, help request, watcher error, attention alert with `triggerTurn` not false) or from the receiver showing a letter as a steer (`message-receiver.ts`); Pi continues the run;
2. no reporting child left (registry change notification): the run settles, print mode disposes, the process exits;
3. `session_shutdown` (SIGTERM/SIGHUP dispose, any shutdown).

The hold opens no timer, watcher or socket. The router deletes a child from the registry and queues its report in one synchronous step, so the report is queued when the boundary resumes.

Why the ADR's rejection of a long `agent_before_settle` hold does not apply: it was rejected because the handler has no abort signal and would swallow Escape. Print mode has no Escape and no operator input; its stops are signals, which dispose the session and end the hold through (3).

Receiver: during the hold its delivery state is `running` (`receiver-delivery-state.ts`), so letters are shown as steers; the closing cutoff is skipped while reporting children remain and runs at the boundary after the last report; when the last child leaves without a report, the inbox closes at `agent_settled`.

Questions: `question-intake.ts` declines a child's question when the parent waits for that child (sync launch, mixed-batch barrier, `subagent_wait`), when print mode has no durable turn, or when the durable-turn parent does not run that child in its process. Otherwise the question takes the live path.

Launch: `startup-invocation.ts` (`isHeadlessLaunchSession`, `shouldForceSynchronousLaunch`) now take the session (`hasUI`, `mode`) and do not force sync for a print/JSON session with the durable turn; the roster labels follow (`awaitAllLaunches` false); `subagent_resume` follows the same rule; `llm-as-a-verifier` launches stay sync under the durable turn (the hold does not count them). The tool prompt for a `-p` invocation with the durable turn uses the async text plus one line about the open run.

Toggle: a new `PI_SUBAGENT_DISABLE_DURABLE_TURN=1` (not the coordinator-only-turn flag, which is about stopping after launch-only batches; the two are independent). Inherited by children, so it applies to the whole tree.

Scope: RPC mode and no-UI hosts that are not print modes keep the sync wait. Interactive parents are unchanged (the hold never runs in the TUI), so no Herdr scenario is needed.

The repository has no property-testing library; the decline rule is covered by a table test over every case (`test/runtime/question-intake.test.ts`).

## Round 1 repairs (review 2026-10-27)

- Watched parents. A background child that holds for its own children writes `<session>.durable-wait` (`src/session/durable-wait-marker.ts`). It writes the marker at its first hold and keeps it until `agent_settled` or `session_shutdown`. It also removes a stale marker at `session_start`. The caller's terminal-summary reaper (`background-watch.ts`) skips a child while the marker exists, and it starts its stability clock again after the marker is gone. The grace period is unchanged.
- Late launches. The closing cutoff can run at the boundary of the last report, before Pi continues the run with that report. When the continuation launches or resumes a child, the receiver's subscription to the running registry undoes the cutoff (`reopenAfterCutoff`). It watches the inbox again and shows the letters that arrived in the meantime. This works in both handler orders.
- Earlier continuations and alerts. The hold does not start when an earlier handler already set `event.continue`; the next boundary holds instead. While the run is held, the attention poll hands every alert that is due at that moment to the hold (`continueHeldRun`). The hold then returns them as boundary entries with `continue: true`, so the run continues once with all of them, as with the alerts' own boundary injection. Round 2 changed this: one steer per alert cost one continuation per alert under Pi's default `one-at-a-time` steering mode. An alert that was due before the hold is delivered in one of two ways. If the alert handler is loaded first, its boundary handler continues the run. If it is loaded second, the poll delivers the alert within one poll interval (2 s).
- Roster. In a durable-turn session, `awaitVerifierLaunches` labels `llm-as-a-verifier` agents `tool_return: wait_here`.

## Round 3: the hold and an error outcome (review 2026-10-27)

Decision: the hold starts only after a `completed` outcome. A run that ended in an error, or was aborted, does not hold. It ends as it did before ticket 15: print mode disposes the session, and the children's `parent-close-policy` applies as at any other parent exit.

- README "Stuck signs and needs-attention alerts": "A run that ended in an error records it without continuing." A hold after an error would continue the run at the next report, letter or alert. Each of these would become an implicit retry of a model request that Pi's own retry settings did not repeat.
- ADR 0006, "Terminal outcome precedence": the parent's own facts decide. The parent's failed run is such a fact. Its children's fate then follows the close policy, as for any other end of the parent's run.
- An aborted run in print mode is a signal-driven shutdown, and the existing `session_shutdown` path already covers it.
- The staged entries (`continueHeldRun`) now follow the alerts' boundary policy as well. They are always recorded, and they continue only a `completed` outcome or an already requested `continue`. Under the start condition only a completed run is held, so this policy is a second guard. Mutation M5 shows that it records without continuing when the start condition is removed.
