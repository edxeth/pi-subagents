# 12: Message anyone in the tree

**What to build:** Any member messages any other member of its tree when both sides' rules allow it: siblings, ancestors, descendants, cousins and the top-level session, addressed by id, tree path, `parent`, `root`, or a unique name. A small tree directory (one record per member written on state change, no heartbeats, the tree identity persisted so a resumed top-level session rejoins, launch-time rule snapshots) supports addressing, discovery lists filtered by the rules, and a metadata log of every message. Sideways and long-hop messages have a budget of 2 per sender per task; children whose rules allow siblings get one roster line in their task. Contract details: `.scratch/subagent-comms/design.md` section 0 (normative once ticket 01's ADR exists).

**Blocked by:** 05 (Mail survives crashes, Escape and reloads), 06 (Context and loop limits), 07 (Messaging rules in agent files), 08 (Questions replace caller_ping)

**Status:** ready-for-agent

- [x] Ambiguous names, and names that now point to a different member, are refused with the candidates.
- [x] Every selector from ticket 07 evaluates against real members.
- [x] Envelopes from siblings and other non-family members say "information only".
- [x] Verifier attempts never appear in the directory.
- [ ] Live test built from `scripts/live-test-common.mjs` (registered as a `test:*` script), feature on and off, with at least two of the user-named models from different families (`zai/glm-5.3:max`, `anthropic/claude-opus-5-5:high`, `openai/gpt-6.1-sol:high`, passed through `PI_SUBAGENT_LIVE_MODEL`, never hardcoded); parent and child session JSONL read and the outcome recorded in the handoff. Scenarios: top level to a grandchild, and sibling to sibling.
- [ ] `npm run verify` passes on the final tree, and an independent reviewer approves the diff.

Not started (2026-10-27, orchestrator): blocked by ticket 02 (marked blocked after its third review round; see its Blocker line), directly or through tickets 05 and 08. The merged first slice (tickets 01, 03, 04, 06, 07, 09, 11) is at feat/comms 1e8e91aa7.
