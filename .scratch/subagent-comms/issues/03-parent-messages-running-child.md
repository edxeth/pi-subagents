# 03: Parent messages a running child

**What to build:** A parent sends a short note or request to one of its running direct children with a new `subagent_message` tool. The child, background or interactive, sees it at its next tool boundary, or at once when it is an idle interactive child and the kind is `request`, under a runtime-written header that says it comes from its parent and grants no permissions. Includes: the inbox beside the child's session file (0700 folders, 0600 files, temp file then rename); a child-side receiver in new typebox-free modules (watch plus poll, every handle unref'd, closed at session shutdown, reload-aware); delivery as a steer; the print-mode closing cutoff (the inbox is drained once before the run settles, later letters stay queued); the envelope and tool text from the design; receipts; the 2 KiB body cap; model-only exposure; the default rules (`parent, children`) enforced at both ends; no tool and no inbox for `llm-as-a-verifier` attempts; `PI_SUBAGENT_DISABLE_MESSAGING=1`; the tool allowed in orchestrator mode; renderers for the message and the receipt; a README section. Contract details: `.scratch/subagent-comms/design.md` section 0 (normative once ticket 01's ADR exists).

**Blocked by:** 01 (Record the tree-messaging design)

**Status:** ready-for-agent

- [ ] A background child receives a parent note mid-run and acts on it; the parent's receipt says accepted and names the child's state.
- [ ] An idle interactive child is woken by a `request`; a `note` does not wake it.
- [ ] A `pi -p` child with the receiver installed still exits at the end of its run (regression test).
- [x] Sending to an exited or unknown child is refused with guidance (`subagent_resume` for an exited child).
- [x] Verifier attempts have no tool and refuse letters at intake; the off switch removes the tool and the receiver.
- [x] `/cmd` and `/skill:x` text inside a message stays plain text.
- [x] Startup cost is measured with the AGENTS.md hyperfine command; no new module-level typebox, pi-ai or pi-tui import enters the child extension graph; `npm run size` passes (new code in new files).
- [ ] Live test built from `scripts/live-test-common.mjs` (registered as a `test:*` script), feature on and off, with at least two of the user-named models from different families (`zai/glm-5.3:max`, `anthropic/claude-opus-5-5:high`, `openai/gpt-6.1-sol:high`, passed through `PI_SUBAGENT_LIVE_MODEL`, never hardcoded); parent and child session JSONL read and the outcome recorded in the handoff.
- [ ] `npm run verify` passes on the final tree, and an independent reviewer approves the diff.

Blocker: the live scripts (scripts/test-e2e-live-parent-message.mjs, the Herdr TUI scenario) were not written: the implementer ran out of context. The `pi -p` exit box is proven only by a real Node process that installs the receiver and returns like print mode (test/runtime/message-receiver-exit.test.ts), not by a live `pi -p` run.
