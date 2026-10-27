# Ticket 14: how a background child waits for its answer

Decision: option (b), an explicit wait tool, `subagent_wait_answer`, for background (`pi -p`) children. Interactive auto-exit children use the existing stay-open pattern of `src/tools/subagent-done.ts` (the `agent_end` handler returns early while a question is open, as it does while children run), implemented in `src/tools/answer-hold.ts`.

## Evidence

1. Pi's print mode disposes the session right after the prompt settles. `node_modules/@earendil-works/pi-coding-agent/dist/modes/print-mode.js` (Pi 1.4.0), `runPrintMode`: `await session.prompt(initialMessage)`, then in `finally`: `await disposeRuntime()`, which runs `runtimeHost.dispose()`. `dist/core/agent-session-runtime.js` `dispose()` emits `session_shutdown` (reason `quit`) and calls `session.dispose()`, which aborts the agent and invalidates every extension context. So option (a), a hold before exit, can keep the process alive, but the session is already shut down and disposed: the reply could never be shown to the model, and the child could never continue. It could only delay the exit, which is no wait for an answer.
2. A hold inside the run, in `agent_before_settle`, is rejected by ADR 0006 ("Considered options"): the handler gets no abort signal, so the hold swallows Escape.
3. A tool call runs inside the agent loop: it gets the run's abort signal, the receiver shows a letter that arrives during the call as a steer (`src/runtime/message-receiver.ts`, state "running"), and the model reads it in the next request after the tool returns.
4. SIGTERM: `print-mode.js` registers a SIGTERM (and SIGHUP) handler that calls `disposeRuntime()` and then `process.exit(143)`. Disposal emits `session_shutdown`; the wait tool ends every running wait on it and clears its deadline timer, and `session.dispose()` aborts the run. Measured in `test/tools/answer-wait-process.test.ts` with a real `pi -p` process: exit code 143 well inside 3 s after SIGTERM, sidecar `done` (no "needs input").
5. Keeping the process alive during the wait: Node exits when no referenced handle is left, even while a promise is pending, and every infrastructure handle in the child graph is `unref()`'d. So the wait's deadline timer is referenced while the call waits, and cleared when it ends and at `session_shutdown`. Mutation check M2 (`mutation-checks.txt`): with the timer `unref()`'d, all three real-process tests fail (the child exits mid-wait). The ADR "Transport" Watching row now names this second, narrower exception.
6. Interactive Escape while idle: `dist/modes/interactive/interactive-mode.js` `setupKeyHandlers`: `onEscape` aborts only while streaming or running bash; idle, it only arms the double-Escape tree selector. Extensions get no event. `ctx.ui.onTerminalInput` (`dist/core/extensions/types.d.ts`) observes raw input; `src/runtime/cache-warming-lifecycle.ts` already uses it for Escape. The hold uses it without consuming the key.

## The deadline

- `reply-deadline: <seconds>` in the agent file (positive safe integer, rejected otherwise, like `timeout`), default 600 s (design.md 5.6 proposed 10 minutes). Passed in `PI_SUBAGENT_REPLY_DEADLINE` at launch (blank when unset, so a child never inherits its parent's value) and at resume (from the first launch metadata record, field `replyDeadline`). `src/runtime/reply-deadline.ts` is typebox-free.
- Absolute: counted from the moment the child asked (`OpenQuestion.askedAt`), not from when the wait started.
- Reaching it: `QuestionOutcome.endAtReplyDeadline` records "needs input" (the `ping` sidecar) with the question and the last report, then `terminate: true` plus the 750 ms forced exit, as ask and end does. The parent reads a ping with exit 0: row 2, never row 3 (`test/runtime/terminal-outcome-precedence.test.ts`, new row). A time-limit kill before the deadline writes only the shutdown's `done`, which the parent's time-limit facts outrank (row 3, existing tests).

## Not chosen

- Waiting in interactive children through the tool too: the ticket and the ADR place the interactive wait in the stay-open pattern; the tool is registered only without `PI_SUBAGENT_SURFACE`.
- Capping the deadline by the remaining `timeout`/`idle-timeout` budget (design.md 5.6): not needed for correctness, because a time limit that fires first wins; the README tells users to set `idle-timeout` above the reply deadline when a child must be able to wait it out.
