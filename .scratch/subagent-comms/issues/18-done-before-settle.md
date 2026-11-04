# 18: An auto-exit child writes its `done` verdict before its run settles

**What to fix:** The child-side auto-exit handler decides at `agent_end` (`src/tools/subagent-done.ts`): with nothing pending and no child or job running, `endRun()` writes the `done` exit sidecar and the completion entry at once. Pi can still continue the run after `agent_end`: with a message queued while the `agent_end` handlers ran (Pi 1.4.0 `_handlePostAgentRun` checks `agent.hasQueuedMessages()`), and with an `agent_before_settle` handler that asks to continue (the receiver's closing cutoff with letters it drained, due needs-attention alerts, another extension). `ctx.hasPendingMessages()` cannot see the queued case for custom messages: Pi counts only queued user text (`pendingMessageCount`), not custom messages queued with `agent.steer()` (`sendCustomMessage`).

What an early `done` does:

- An interactive (mux-pane) child: the parent's `pollForExit` (`src/mux/poll.ts`) returns as soon as it consumes the sidecar, and `buildInteractiveGenerationResult` (`src/runtime/interactive-watch.ts`) closes the pane, which cuts the continuation off; the caller gets the earlier text. Known from source only; no live reproduction.
- A background (`pi -p`) child: since issue 17 the run-open marker keeps the caller's watcher from reaping the continuation, and the caller reads the final text from the transcript at exit. The early sidecar stays, though: a later `done` cannot replace it (`writeSubagentExitSidecar` refuses to supersede a non-error outcome), so its context and token figures are from before the continuation, and the caller skips its time-limit enforcement once a sidecar exists (`hasSubagentExitSidecar` in `src/runtime/background-watch.ts`).

Fix direction (from the issue 17 reviews, not decided): keep `agent_end` for the error, recovery and operator decisions, but publish a successful verdict only when the run settles with nothing pending, counting the deliveries pi-subagents queued or holds for the run (reports, letters, job reports, pings, answers) until Pi takes them in. Keep the explicit `subagent_done`, needs-input, timeout and abort paths as they are.

**Blocked by:** 17

**Status:** needs-triage

- [ ] Decide the design; a real `pi -p` regression for the before-settle continuation and an interactive one for the pane path, red before the fix.
- [ ] README "Child lifecycle" if the stated behavior changes.

Upstream report (draft, not filed): "`ctx.hasPendingMessages()` ignores custom messages queued with `pi.sendMessage(..., { deliverAs: 'steer' })`. In Pi 1.4.0 `AgentSession.pendingMessageCount` counts `_steeringMessages` and `_followUpMessages` only (user text queued through `steer()`/`followUp()`). `sendCustomMessage` queues a custom steer or follow-up with `agent.steer()`/`agent.followUp()` and does not count it, so an `agent_end` handler that asks `ctx.hasPendingMessages()` whether the run will go on gets `false` while Pi will continue the run with that message (`_handlePostAgentRun` checks `agent.hasQueuedMessages()`). Suggestion: include `agent.hasQueuedMessages()` in `hasPendingMessages()`, or expose it to extensions."
