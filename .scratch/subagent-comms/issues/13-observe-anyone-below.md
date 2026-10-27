# 13: Observe anyone below you

**What to build:** A member observes any of its descendants, grandchildren and deeper, through the tree directory, with the same levels as ticket 09. Alerts still go only to the direct parent; deeper observers are told they get no alerts.

**Blocked by:** 09 (Observe direct children), 12 (Message anyone in the tree)

**Status:** ready-for-agent

- [x] The top-level session reads a grandchild's status and steps.
- [x] Non-descendants are refused.
- [x] Live test built from `scripts/live-test-common.mjs` (registered as a `test:*` script), feature on and off, with at least two of the user-named models from different families (`zai/glm-5.3:max`, `anthropic/claude-opus-5-5:high`, `openai/gpt-6.1-sol:high`, passed through `PI_SUBAGENT_LIVE_MODEL`, never hardcoded); parent and child session JSONL read and the outcome recorded in the handoff.
- [ ] `npm run verify` passes on the final tree, and an independent reviewer approves the diff.

Not started (2026-10-27, orchestrator): blocked by ticket 02 (marked blocked after its third review round; see its Blocker line), directly or through tickets 05 and 08. The merged first slice (tickets 01, 03, 04, 06, 07, 09, 11) is at feat/comms 1e8e91aa7.
