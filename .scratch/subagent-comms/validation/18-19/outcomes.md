# Issue 17 follow-ups: evidence and decisions

Baseline: d15e32185. Worktree: /home/devkit/.herdr/worktrees/pi-subagents/issue17-followups.
Raw evidence: /home/devkit/.cache/issue17-followups.
User approved provenance-only reporting for 19, settlement-based automatic success for 18, and live models anthropic/claude-sonnet-5-5:high and openai/gpt-6-luna:high. No publication, live-main integration, or old-artifact deletion is authorized.

## Ticket 19
The existing stable-report watcher test failed before the change: expected watcher-reaped, actual subagent.
The result keeps exit code 0 from the done sidecar even when the process exits 143.
The watcher suite passes all 10 tests. Wait and detached delivery tests initially failed because summarySource was absent from details; both pass after forwarding reap provenance.
Live reap2-* runs use the real caller watcher and a deliberate fixture timer leak across shutdown. Both models return CONTINUED, watcher-reaped, the SIGTERM notice, and exit 0. The earlier reap-* attempt closed its timer at shutdown and exercised normal exit instead; it is not reaper evidence.

## Ticket 18
The real pi -p cutoff fixture with auto-exit off passes. With auto-exit on, the baseline writes done with outputTokens=3 before a continuation asks its second question. The fixed run has no verdict at that point and records outputTokens=6 at final settlement.
Command: env $(env | grep -o '^PI_SUBAGENT_[A-Z_]*' | sed 's/^/-u /') node --test --test-name-pattern='closing cutoff' test/tools/answer-wait-process.test.ts
A deliberate mutation replacing successPending=true with endRun(ctx) reproduces the same failure; restored code passes. Logs: settlement-mutation.log and settlement-green.log.

Live harness: live-settle.mjs.txt (copy of the raw evidence harness).
Baseline TUI run (live-baseline-tui): INITIAL only, early verdict at agent_end/before-settle. The harness closes the real tmux pane when the completion sidecar appears, as the caller's pane poll does. This is a real TUI child, not a print-mode simulation of interactive launch.
Treatment: live-<model>-<auto>-<tui> for two models, auto-exit 0/1, print/TUI, eight runs. Every transcript has INITIAL then CONTINUED; every before-settle observation has no sidecar. Auto-exit treatment writes done at settlement. Manual TUI cases are stopped by the harness after observing settlement.
These are child lifecycle experiments with a deterministic Node caller, not model-driven parent delegation; parent/child duplicate-work classification is not applicable. Reap runs additionally exercise the actual background watcher. Each setup uses live-test-common.mjs, private config, explicit coordinator-only opt-out=0, and no context files. The harness removes its temporary credential copies and preserves only the transcript, event log, result, output, and TUI screen.

## Suspected stale provider-error label
error-baseline runs the baseline child in real pi -p with an offline provider: insufficient_quota (recoveryKind none), a custom steer queued at agent_end, then RECOVERED. Shutdown reports done with outputTokens=2, not error. The suspected ordinary queued-report path did not reproduce. No speculative production change or ticket 20 was added. This does not prove all possible recovery/error interleavings safe.

## Upstream draft
The same error-baseline trace shows hasPendingMessages=false after sendMessage(... deliverAs: steer, triggerTurn: true), followed by the queued continuation. Installed Pi 1.4.0 source confirms pendingMessageCount counts only _steeringMessages and _followUpMessages; sendCustomMessage directly queues agent.steer/agent.followUp. The draft in ticket 18 remains local.

## Verification boundaries
Existing lifecycle tests now emit agent_settled before asserting automatic success. Their original assertions are retained. Operator takeover, questions, explicit completion, tool-boundary recovery, provider recovery, and background-job holds remain covered.
No property-testing framework is declared or used in this repository. Deterministic event/process tests cover these state invariants; no new dependency or home-grown random harness was added. A future property-testing adoption could generate event sequences, but is not needed to reproduce these failures.
No context-file correction or new durable rule was identified beyond existing instructions.
Final checks are recorded under /home/devkit/.cache/issue17-followups/final/.

## Review repair round 1
The first verify run passed typecheck, lint, formatting, dead-code and size, but failed one exact summary assertion in timeout-wrap-up-lingering-report.test.ts (3,637 passed, one failed, five skipped). The first changed-line report covered 36/36 executable changed lines.
The reviewer additionally reproduced Escape during before-settle followed by an autonomous wake: the staged success was skipped, but auto-exit was not permanently disabled.

The settlement handler now invalidates staged success and invokes the existing interactive operator-takeover behavior on aborted settlement, even when no success was staged. Two new event regressions failed before the fix (missing warning), pass afterward, keep the next automatic wake open, and verify explicit /auto-exit re-arm still closes the session. Logs: abort-red.log and abort-green.log. The full notification suite passes 12 tests.
The lingering timeout-wrap-up assertion now matches the notice plus the complete original report and asserts watcher-reaped. Existing exit code, timeout, and wrap-up assertions remain. Its focused process test passes.

Live TUI confirmation in escape-<model>: both approved models answer INITIAL, receive Escape during the observer's before-settle wait, then answer WOKEN on an automatic custom-message wake. Both settlement records have no sidecar; the screen shows the persistent Auto-exit disabled warning/status. A sidecar appears only when the harness subsequently closes the pane. These are real TUI Escape inputs, not recorder-only evidence. The copied harness includes this ESCAPE mode.
Repaired-tree checks: final/verify2 and final/coverage2; coverage artifact: /home/devkit/.cache/issue17-followups/coverage2/report.json.
