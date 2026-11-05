# 18: An auto-exit child writes its `done` verdict before its run settles

**What to fix:** The child-side auto-exit handler decides at `agent_end` (`src/tools/subagent-done.ts`): with nothing pending and no child or job running, `endRun()` writes the `done` exit sidecar and the completion entry at once. Pi can still continue the run after `agent_end`: with a message queued while the `agent_end` handlers ran (Pi 1.4.0 `_handlePostAgentRun` checks `agent.hasQueuedMessages()`), and with an `agent_before_settle` handler that asks to continue (the receiver's closing cutoff with letters it drained, due needs-attention alerts, another extension). `ctx.hasPendingMessages()` cannot see the queued case for custom messages: Pi counts only queued user text (`pendingMessageCount`), not custom messages queued with `agent.steer()` (`sendCustomMessage`).

What an early `done` does:

- An interactive (mux-pane) child: the parent's `pollForExit` (`src/mux/poll.ts`) returns as soon as it consumes the sidecar, and `buildInteractiveGenerationResult` (`src/runtime/interactive-watch.ts`) closes the pane, which cuts the continuation off; the caller gets the earlier text. Known from source only; no live reproduction.
- A background (`pi -p`) child: since issue 17 the run-open marker keeps the caller's watcher from reaping the continuation, and the caller reads the final text from the transcript at exit. The early sidecar stays, though: a later `done` cannot replace it (`writeSubagentExitSidecar` refuses to supersede a non-error outcome), so its context and token figures are from before the continuation, and the caller skips its time-limit enforcement once a sidecar exists (`hasSubagentExitSidecar` in `src/runtime/background-watch.ts`).

Fix direction (from the issue 17 reviews, not decided): keep `agent_end` for the error, recovery and operator decisions, but publish a successful verdict only when the run settles with nothing pending, counting the deliveries pi-subagents queued or holds for the run (reports, letters, job reports, pings, answers) until Pi takes them in. Keep the explicit `subagent_done`, needs-input, timeout and abort paths as they are.

**Blocked by:** none (17 resolved)

**Status:** resolved

- [x] Decide the design; a real `pi -p` regression for the before-settle continuation and an interactive one for the pane path, red before the fix.
- [x] README "Child lifecycle" if the stated behavior changes.

Upstream report (draft, not filed): "`ctx.hasPendingMessages()` ignores custom messages queued with `pi.sendMessage(..., { deliverAs: 'steer' })`. In Pi 1.4.0 `AgentSession.pendingMessageCount` counts `_steeringMessages` and `_followUpMessages` only (user text queued through `steer()`/`followUp()`). `sendCustomMessage` queues a custom steer or follow-up with `agent.steer()`/`agent.followUp()` and does not count it, so an `agent_end` handler that asks `ctx.hasPendingMessages()` whether the run will go on gets `false` while Pi will continue the run with that message (`_handlePostAgentRun` checks `agent.hasQueuedMessages()`). Suggestion: include `agent.hasQueuedMessages()` in `hasPendingMessages()`, or expose it to extensions."

Resolution: Reproduced the early verdict in a real print-mode cutoff continuation (retained regression: "closing cutoff" in `test/tools/answer-wait-process.test.ts`) and in a live run of a real TUI child in a tmux pane. Automatic success is now staged at agent_end and published at agent_settled; a subsequent agent_start invalidates the staged decision. Existing recovery, operator, question, explicit completion and timeout paths remain separate. The ordinary queued-report stale-error suspicion did not reproduce on the baseline and was not changed. The pending-message upstream defect was confirmed locally; the report remains unfiled by user instruction. Evidence: `../validation/18-19/outcomes.md`.

Evidence scope for the pane path: the TUI child is real, but its caller is a deterministic Node harness (`../validation/18-19/live-settle.mjs.txt`). The harness emulates the parent's sidecar poll: it ends the run when the exit sidecar appears. No real parent (`pollForExit` in `src/mux/poll.ts`, `buildInteractiveGenerationResult` in `src/runtime/interactive-watch.ts`) took part, and no real-parent pane test is retained. The retained pane-surface regressions are event-level tests of the child extension (`test/tools/subagent-done-autoexit-notify.test.ts`).

Not covered: in Sol's real SDK probe, a report that the Escape-safe delivery adapter held during `agent_before_settle` was released after settlement into Pi's deferred actions, and the `done` verdict was already written when the continuation for that report started (`~/.cache/issue17-followups/sol-held-report.jsonl`; review `~/.pi/artifacts/reviewer/issue17-followups-sol-lifecycle-review-20261105-071544.md`). The probe injects the report with a live-child count of zero. It does not show whether the normal tracked-child path reaches this state, because a child still running at `agent_end` prevents staging. Delivery that is released after settlement is not verified by this ticket.

Related: the ticket 18/19 reviews found two separate recovery defects, now implemented in tickets 20 (`20-recovery-after-settlement-abort.md`) and 21 (`21-stale-recovery-during-child-hold.md`), and the wrap-up startup reap in ticket 22 (`22-wrapup-reaped-before-start.md`).

