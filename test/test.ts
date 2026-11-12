// Each suite registers its tests with node:test while it loads, so importing it is the registration.
// Imports run one after another to keep suite registration in this exact order.
await import("./auto-exit.test.ts");

await import("./session/session.test.ts");

await import("./session/session-wire-reader.test.ts");

await import("./session/session-json-fallback.test.ts");

await import("./session/child-session-storage.test.ts");

await import("./session/exit-sidecar.test.ts");

await import("./session/timeout-sidecar.test.ts");

await import("./session/answer-wait-sidecar.test.ts");

await import("./session/worktree-sidecar.test.ts");

await import("./session/launch-metadata-reader.test.ts");

await import("./session/orchestrator-state.test.ts");

await import("./tools/subagent-done.test.ts");

await import("./tools/startup-invocation.test.ts");

await import("./tools/subagent-tool-renderers.test.ts");

await import("./tools/question-outcome.test.ts");

await import("./tools/child-question.test.ts");

await import("./runtime/question-sender.test.ts");

await import("./runtime/parent-presence.test.ts");

await import("./tools/question-batch-session.test.ts");

await import("./tools/answer-hold.test.ts");

await import("./tools/answer-wait-process.test.ts");

await import("./tools/answer-wait-tool.test.ts");

await import("./tools/subagent-message-tool.test.ts");

await import("./tools/verifier-target-refusal.test.ts");

await import("./session/root-owner.test.ts");

await import("./runtime/root-messaging-ownership.test.ts");

await import("./tools/subagent-done-messaging.test.ts");

await import("./session/inbox.test.ts");

await import("./session/inbox-transcript.test.ts");

await import("./session/child-launch-records.test.ts");

await import("./runtime/recovered-family.test.ts");

await import("./runtime/message-envelope.test.ts");

await import("./runtime/message-receiver.test.ts");

await import("./runtime/receiver-wake-rule.test.ts");

await import("./runtime/message-receiver-identity.test.ts");

await import("./runtime/message-receiver-delivery-state.test.ts");

await import("./runtime/durable-turn.test.ts");

await import("./runtime/durable-turn-process.test.ts");

await import("./runtime/exit-signals.test.ts");

await import("./runtime/background-jobs.test.ts");

await import("./runtime/background-job-log.test.ts");

await import("./runtime/background-job-log-retention.test.ts");

await import("./runtime/background-job-records.test.ts");

await import("./runtime/background-job-sweep.test.ts");

await import("./runtime/question-intake.test.ts");

await import("./runtime/claimed-letter-recovery.test.ts");

await import("./runtime/unsettled-run.test.ts");

await import("./runtime/message-sender.test.ts");

await import("./runtime/tree-addressing.test.ts");

await import("./session/tree-directory.test.ts");

await import("./tools/tree-messaging.test.ts");

await import("./launch/sibling-roster.test.ts");

await import("./runtime/message-receiver-exit.test.ts");

await import("./runtime/message-receiver-no-session.test.ts");

await import("./runtime/attempt-intake-refusal.test.ts");

await import("./runtime/delivery-pacing.test.ts");

await import("./runtime/delivery-window.test.ts");

await import("./runtime/delivery-window-session.test.ts");

await import("./runtime/in-flight-letters.test.ts");

await import("./runtime/task-scope.test.ts");

await import("./launch/parent-inbox-env.test.ts");

await import("./launch/no-session-cleanup.test.ts");

await import("./runtime/parent-inbox-receiver.test.ts");

await import("./tools/child-messaging.test.ts");

await import("./runtime/message-rules.test.ts");

await import("./runtime/message-rules-enumeration.test.ts");

await import("./agents/message-rule-fields.test.ts");

await import("./launch/message-rules-launch.test.ts");

await import("./launch/reply-deadline-launch.test.ts");

await import("./tools/optional-dependency.test.ts");

await import("./tools/optional-typebox-registration.test.ts");

await import("./tools/child-extension-coexistence.test.ts");

await import("./runtime/background-host-note-view.test.ts");

await import("./tools/subagent-tool-input.test.ts");

await import("./tools/subagent-launch-errors.test.ts");

await import("./tools/worktree-launch-notes.test.ts");

await import("./tools/resume-tool-worktree.test.ts");

await import("./tools/subagent-kill-tool.test.ts");

await import("./tools/skill-visibility.test.ts");

await import("./tools/child-system-prompt.test.ts");

await import("./vf/verifier-profile.test.ts");

await import("./vf/supervisor.test.ts");

await import("./vf/supervisor-runtime.test.ts");

await import("./vf/attempt-worktrees.test.ts");

await import("./vf/attempt-sweep.test.ts");

await import("./vf/attempt-finalize.test.ts");

await import("./worktree/git.test.ts");

await import("./worktree/paths.test.ts");

await import("./worktree/snapshot.test.ts");

await import("./worktree/record.test.ts");

await import("./worktree/claim.test.ts");

await import("./worktree/liveness.test.ts");

await import("./worktree/include.test.ts");

await import("./worktree/capture.test.ts");

await import("./worktree/guard.test.ts");

await import("./worktree/handoff.test.ts");

await import("./worktree/sweep.test.ts");

await import("./worktree/create.test.ts");

await import("./vf/flatten.test.ts");

await import("./vf/criteria.test.ts");

await import("./vf/verifier-bridge.test.ts");

await import("./vf/bridge-contract.test.ts");

await import("./vf/run-manifest-reader.test.ts");

await import("./vf/run-client-guards.test.ts");

await import("./vf/verified-run.test.ts");

await import("./vf/delivery-protocol.test.ts");

await import("./vf/provenance-notice.test.ts");

await import("./vf/run-result-shapes.test.ts");

await import("./vf/capability-gate.test.ts");

await import("./vf/attempt-handoff.test.ts");

await import("./vf/attempt-handoff-live.test.ts");

await import("./vf/attempt-child-contract.test.ts");

await import("./vf/attempt-resume.test.ts");

await import("./tools/tool-policy.test.ts");

await import("./tools/builtin-extension-policy.test.ts");

await import("./tools/subagent-done-autoexit-notify.test.ts");

await import("./tools/subagent-context-reminders.test.ts");

await import("./tools/timeout-reminders.test.ts");

await import("./tools/child-progress-stamp.test.ts");

await import("./tools/answer-wait-declaration.test.ts");

await import("./session/child-state-recorder.test.ts");

await import("./session/run-open-marker.test.ts");

await import("./session/child-call-streak.test.ts");

await import("./session/child-state-sidecar.test.ts");

await import("./session/session-steps.test.ts");

await import("./session/transcript-export.test.ts");

await import("./session/task-budget-sidecar.test.ts");

await import("./runtime/child-observation.test.ts");

await import("./runtime/child-stuck-signs.test.ts");

await import("./runtime/attention-alerts.test.ts");

await import("./runtime/attention-alerts-escape.test.ts");

await import("./runtime/transcript-export-lifetime.test.ts");

await import("./tools/subagent-status-tool.test.ts");

await import("./tools/background-command.test.ts");

await import("./tools/background-command-policy.test.ts");

await import("./tools/replaced-bash-jobs.test.ts");

await import("./tools/session-bash.test.ts");

await import("./runtime/job-widget.test.ts");

await import("./tools/subagent-status-descendants.test.ts");

await import("./tools/subagent-status-transcript.test.ts");

await import("./tools/worktree-child.test.ts");

await import("./tools/worktree-child-session.test.ts");

await import("./tools/exit-signal.test.ts");

await import("./session/completion-reason.test.ts");

await import("./tools/subagent-done-recovery.test.ts");

await import("./tools/subagent-done-recovery-supersede.test.ts");

await import("./tools/subagent-done-compaction-takeover.test.ts");

await import("./tools/subagent-done-operator-owned-recovery.test.ts");

await import("./tools/subagent-done-signal-cleanup.test.ts");

await import("./tools/provider-error-recovery.test.ts");

await import("./tools/subagents-view.test.ts");

await import("./tools/agents-tab-toggle.test.ts");

await import("./tools/orchestrator-view.test.ts");

await import("./tools/overlay-detail-sections.test.ts");

await import("./tools/overlay-completed-session.test.ts");

await import("./tools/message-renderers.test.ts");

await import("./tools/resume-renderers.test.ts");

await import("./artifacts/storage.test.ts");

await import("./launch/append-system-inheritance.test.ts");

await import("./launch/autoexit-persistence.test.ts");

await import("./launch/child-launch-plan.test.ts");

await import("./launch/builtin-extension-launch.test.ts");

await import("./launch/child-message-tool-launch.test.ts");

await import("./launch/child-env.test.ts");

await import("./launch/child-context-boundary.test.ts");

await import("./launch/env-capsule.test.ts");

await import("./launch/run-child.test.ts");

await import("./launch/shell-command.test.ts");

await import("./launch/shell-command-runtime.test.ts");

await import("./launch/interactive-delivery-failure.test.ts");

await import("./launch/launch-coordinator.test.ts");

await import("./launch/launch-overrides.test.ts");

await import("./launch/launch-metadata.test.ts");

await import("./launch/task-expansion.test.ts");

await import("./launch/resume-artifact-and-expansion.test.ts");

await import("./launch/herdr-interactive-launch.test.ts");

await import("./launch/config.test.ts");

await import("./launch/skill-visibility.test.ts");

await import("./launch/resume-model-config.test.ts");

await import("./launch/model-tags.test.ts");

await import("./launch/env-frontmatter.test.ts");

await import("./launch/worktree-launch.test.ts");

await import("./launch/worktree-launch-ownership.test.ts");

await import("./agents/definitions-agent-list.test.ts");

await import("./agents/agent-list-runtime-contract.test.ts");

await import("./agents/model-refs.test.ts");

await import("./agents/spawn-fields.test.ts");

await import("./agents/timeout-fields.test.ts");

await import("./agents/verified-field.test.ts");

await import("./agents/verified-field-split.test.ts");

await import("./agents/enabled-toggle.test.ts");

await import("./agents/worktree-field.test.ts");

await import("./spawn/policy.test.ts");

await import("./runtime/launch-results.test.ts");

await import("./runtime/result-router.test.ts");

await import("./runtime/coordinator-turn-hardening.test.ts");

await import("./runtime/background-watch.test.ts");

await import("./runtime/process-group-liveness.test.ts");

await import("./runtime/background-watch-timeout.test.ts");

await import("./runtime/background-watch-zombie-group.test.ts");

await import("./runtime/background-watch-shutdown-deadline.test.ts");

await import("./runtime/background-watch-settlement.test.ts");

await import("./runtime/background-watch-kill-error.test.ts");

await import("./runtime/timeout-wrap-up-failed-spawn.test.ts");

await import("./runtime/background-watch-ephemeral-progress.test.ts");

await import("./runtime/background-watch-declared-wait.test.ts");

await import("./runtime/child-progress-observer.test.ts");

await import("./runtime/background-exit-summary.test.ts");

await import("./runtime/timeout-budget.test.ts");

await import("./runtime/timeout-wrap-up.test.ts");

await import("./runtime/timeout-wrap-up-lingering-report.test.ts");

await import("./runtime/timeout-result-delivery.test.ts");

await import("./runtime/state.test.ts");

await import("./runtime/running-registry-lookup.test.ts");

await import("./runtime/transcript-delivery.test.ts");

await import("./runtime/elapsed-format.test.ts");

await import("./runtime/fork-session-manager.test.ts");

await import("./runtime/orchestrator-controller.test.ts");

await import("./runtime/orchestrator-policy-sdk.test.ts");

await import("./runtime/orchestrator-wiring.test.ts");

await import("./agents/ambient-runtime-paths.test.ts");

await import("./launch/fork-session.test.ts");

await import("./runtime/wait.test.ts");

await import("./runtime/wait-question-cycle.test.ts");

await import("./runtime/wait-queued-reply.test.ts");

await import("./runtime/reply-standing.test.ts");

await import("./runtime/open-question-wake.test.ts");

await import("./runtime/parent-presence-watch.test.ts");

await import("./runtime/shutdown-policy.test.ts");

await import("./runtime/worktree-run-end.test.ts");

await import("./runtime/worktree-parent-exit.test.ts");

await import("./runtime/worktree-parent-reload.test.ts");

await import("./runtime/parent-delivery.test.ts");

await import("./runtime/worktree-timeout-restart.test.ts");

await import("./runtime/worktree-run-end-delivery.test.ts");

await import("./runtime/worktree-run-end-failures.test.ts");

await import("./runtime/resume-tool.test.ts");

await import("./runtime/resume-prompt-delivery.test.ts");

await import("./runtime/resume-zellij-delivery.test.ts");

await import("./runtime/resume-env-deny.test.ts");

await import("./runtime/resume-legacy-worktree.test.ts");

await import("./runtime/worktree-resume.test.ts");

await import("./runtime/worktree-resume-takeover.test.ts");

await import("./runtime/worktree-resume-start.test.ts");

await import("./runtime/skill-visibility-env.test.ts");

await import("./runtime/resume-placement.test.ts");

await import("./runtime/resume-context-guard.test.ts");

await import("./runtime/resume-timeout-guard.test.ts");

await import("./runtime/resume-headless-await.test.ts");

await import("./runtime/final-context-usage.test.ts");

await import("./runtime/interactive-watch-usage-source.test.ts");

await import("./runtime/interactive-watch-timeout.test.ts");

await import("./runtime/interactive-watch-declared-wait.test.ts");

await import("./runtime/terminal-outcome-precedence.test.ts");

await import("./runtime/wait-parent-exit.test.ts");

await import("./runtime/interactive-watch-sentinel-cleanup.test.ts");

await import("./runtime/resume-grant.test.ts");

await import("./runtime/spawn-width.test.ts");

await import("./runtime/mixed-batch-classifier.test.ts");

await import("./launch/helpers.test.ts");

await import("./launch/file-polling.test.ts");

await import("./mux/mux.test.ts");

await import("./mux/poll.test.ts");

await import("./mux/herdr.test.ts");

await import("./mux/herdr-core.test.ts");

await import("./mux/herdr-core-placement.test.ts");

await import("./mux/herdr-core-process.test.ts");

await import("./launch/background-host.test.ts");

await import("./runtime/background-watch-hosted.test.ts");

await import("./runtime/resume-hosted.test.ts");

await import("./tools/hosted-terminal-status.test.ts");

await import("./mux/herdr-core-work.test.ts");

await import("./mux/herdr-core-ownership.test.ts");

await import("./mux/herdr-core-cleanup.test.ts");

await import("./mux/herdr-core-reaper.test.ts");

await import("./runtime/hosted-terminal-sweep.test.ts");

await import("./mux/herdr-placement.test.ts");

await import("./mux/runtime-probe.test.ts");

await import("./mux/zellij-placement.test.ts");

await import("./mux/zellij-owned-placement.test.ts");

await import("./mux/zellij-placement-recovery.test.ts");

await import("./mux/zellij-panes.test.ts");

await import("./mux/zellij-anchor-state.test.ts");

await import("./mux/cli-json.test.ts");

await import("./agents/roster-filtering.test.ts");

await import("./agents/roster-limit-fields.test.ts");

await import("./agents/registration-gating.test.ts");

await import("./runtime/outstanding-work.test.ts");

await import("./runtime/cache-warming-work.test.ts");

await import("./runtime/cache-warming-policy.test.ts");

await import("./runtime/delegated-cache-warmer.test.ts");

await import("./runtime/delegated-wait-budget.test.ts");

await import("./runtime/cache-warming-lifecycle.test.ts");

await import("./runtime/cache-warming-provider.test.ts");

await import("./runtime/cache-warming-idle-mode.test.ts");

await import("./runtime/cache-warming-usage.test.ts");

await import("./runtime/cache-warming-retention.test.ts");

await import("./runtime/cache-warming-replacement.test.ts");

await import("./runtime/cache-warming-compatibility.test.ts");

await import("./runtime/completion-handoff.test.ts");

await import("./runtime/steer-survives-escape.test.ts");

await import("./subagents-escape-wiring.test.ts");

await import("./runtime/cache-warming-extension-loading.test.ts");

await import("./mux/herdr-work.test.ts");

await import("./tooling/anti-slop-oxlint.test.ts");

await import("./tooling/pi-free-zone.test.ts");

await import("./subagents-wiring.test.ts");

await import("./session/session-files.test.ts");

await import("./testing/launch-args.test.ts");

await import("./vf/supervisor-teardown.test.ts");

await import("./support/fixture-roots.test.ts");

await import("./support/ambient-spawn-grant.test.ts");
