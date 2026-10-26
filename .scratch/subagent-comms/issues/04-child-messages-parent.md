# 04: Child messages its parent

**What to build:** A running child sends a note or request to its parent with `to: "parent"`; the parent sees it at its next step or is woken when idle (for a `request`). Works for lineage-only, fork and standalone children and across resume and the timeout wrap-up restart. The receipt tells the child the parent's coarse state: idle, inside a named tool for some time, or waiting for this child's result, so the child knows when the parent will read it. Contract details: `.scratch/subagent-comms/design.md` section 0 (normative once ticket 01's ADR exists).

**Blocked by:** 03 (Parent messages a running child)

**Status:** ready-for-agent

- [x] The parent's inbox is passed to every launch, resume and wrap-up restart, including standalone children. (Unit-proven: test/launch/parent-inbox-env.test.ts; the interactive launch record line has no direct test.)
- [x] The parent's receiver starts at its first launch and survives `/reload` with one consumer and no stale runtime calls. (Unit-proven: test/runtime/parent-inbox-receiver.test.ts.)
- [x] A top-level session without a session file still receives child messages (private temporary inbox). (Unit-proven.)
- [x] A child whose parent is in a sync wait for it gets "accepted; your parent reads this after you finish". (Unit-proven: test/tools/child-messaging.test.ts. Live-proven with a real `pi -p` parent, zai/glm-5.3:max and anthropic/claude-opus-5-5:high: `scripts/test-e2e-live-child-message.mjs` scenario sync-on; evidence `.scratch/subagent-comms/validation/04/live-e2e-child-message-*.txt`.)

Blocker: the orchestrator must still run `scripts/test-live-herdr-child-message.mjs` (`npm run test:live-herdr-child-message`, the idle TUI parent woken by a request and not woken by a note) in Herdr with two models, `npm run verify` on the final tree, and the independent review.
- [ ] Live test built from `scripts/live-test-common.mjs` (registered as a `test:*` script), feature on and off, with at least two of the user-named models from different families (`zai/glm-5.3:max`, `anthropic/claude-opus-5-5:high`, `openai/gpt-6.1-sol:high`, passed through `PI_SUBAGENT_LIVE_MODEL`, never hardcoded); parent and child session JSONL read and the outcome recorded in the handoff. Scenarios: background child to idle interactive parent (wake), and child to parent while the parent sync-waits. (Done: `test:e2e-live-child-message`, harness parent and real `pi -p` sync-wait parent, feature on and off, zai/glm-5.3:max and anthropic/claude-opus-5-5:high, 33/33 checks each. Open: the Herdr wake scenario, `test:live-herdr-child-message`, written and linted, not run.)
- [ ] `npm run verify` passes on the final tree, and an independent reviewer approves the diff.
