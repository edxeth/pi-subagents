# Ticket 02: Pi evidence (installed Pi 1.4.0)

Package: `/home/devkit/.bun/install/global/node_modules/@earendil-works/pi-coding-agent` (version 1.4.0; `pi` runs `dist/bundle/cli.js`).
Paths below are relative to `.../node_modules/@earendil-works/`.

## How a child's result reaches a running parent

- `pi-coding-agent/dist/core/agent-session.js:1844` `sendCustomMessage`: while a run is active and `triggerTurn !== false`, a `steer` (or default) custom message goes to `this.agent.steer(appMessage)` (line 1862), the agent's steering queue. With `triggerTurn: false` while streaming it goes to `_pendingCustomMessages` (line 1877), flushed into the transcript at the next turn end or run end (`_startRun` finally, before `_emitAgentSettled` at line 1471). When idle with `triggerTurn: false` it is appended at once (`_appendCustomMessage`, line 1883).
- pi-subagents sends every child result, ping and watcher error with `{ triggerTurn: true, deliverAs: "steer" }` (`src/runtime/result-router.ts`, `src/runtime/running-registry.ts`), through `parentMessageSink` (`src/runtime/parent-delivery.ts`).

## What Escape does

- `pi-coding-agent/dist/modes/interactive/interactive-mode.js:2377-2379`: `defaultEditor.onEscape`: if `session.isStreaming`, `restoreQueuedMessagesToEditor({ abort: true })`.
- `interactive-mode.js:3852` `restoreQueuedMessagesToEditor` calls `clearAllQueues()` first, then `void this.session.abort()`.
- `interactive-mode.js:3820` `clearAllQueues` calls `this.session.clearQueue()`.
- `pi-coding-agent/dist/core/agent-session.js:1944` `clearQueue` copies only `_steeringMessages`/`_followUpMessages` (user-typed text) for the editor and calls `this.agent.clearAllQueues()`.
- `pi-agent-core/dist/agent.js:203` `clearAllQueues` empties the steering and follow-up queues, custom messages included. Custom messages are not in `_steeringMessages`, so nothing is restored to the editor: the result is dropped without a trace.
- The shipped bundle has the same code: `pi-coding-agent/dist/bundle/chunks/chunk-MM3LKT73.js` contains `onEscape=()=>{if(this.session.isStreaming)this.restoreQueuedMessagesToEditor({abort:!0}` and `clearQueue(){...this.agent.clearAllQueues()...}`.
- Every other TUI run abort clears first too: the extension `ctx.abort()` handler (`interactive-mode.js:1480`), shortcut `ctx.abort` (`:1733`), tree navigation (`:4648-4649`).

## What the extension can observe

- `agent-session.js:683` `_emitAgentSettled`: `_isAgentRunActive = false` first, then `agent_settled` with `aborted` (`_agentRunAbortRequested`). A `triggerTurn: false` send there is appended at once without a run.
- `agent-session.js:1971` `abort()`: sets `_agentRunAbortRequested` and calls `agent.abort()`, which aborts the run's signal synchronously; `ctx.signal` is a live getter (`extensions/runner.js:662`).
- A steered custom message that the run takes is emitted as `message_start`/`message_end` with the same message object (`pi-agent-core/dist/agent-loop.js:121-123`; `agent-session.js` `_emitExtensionEvent` passes `event.message` through).

## Outside the TUI

- `pi-coding-agent/dist/modes/rpc/rpc-mode.js:327-329`: RPC `abort` calls `session.abort()` only; the queues stay.
- `agent-session.js` extension `abort` action without a TUI handler: `void this.abort()`, no clear.
- A steer left in the queue is taken by the next run's first poll (`pi-agent-core/dist/agent-loop.js:90`). So outside the TUI a kept steer is not lost, and recording it again would duplicate it.

## Reproduction

`red-before-fix.txt`: `test/runtime/steer-survives-escape.test.ts` drives a real `AgentSession` in TUI mode with an offline provider and does what `onEscape` does (`session.clearQueue(); void session.abort()`). Before the fix the report is missing from the transcript (`0 !== 1`) when it was queued during a tool call, while the model replied, or after the run's last tool boundary.
