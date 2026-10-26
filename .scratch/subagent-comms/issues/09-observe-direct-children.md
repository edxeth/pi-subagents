# 09: Observe direct children

**What to build:** A parent sees where each running child is without asking it. `subagent_status` (model-only, registered with the spawning tools) returns a roster line per child, a status digest (at most about 1 KB: state and age in it, the running tool with an argument preview and elapsed time, last activity age, turns and tool calls, context use, the last 3 tool calls, the last failure, an open question, the last output lines), or recent steps along the active branch (default 20 records and 4 KiB, at most 80 and 16 KiB). The child's runtime writes a small state file on lifecycle and tool events (generation, state and since when, running tool ids with start times including nested calls, last activity, counts, last error, context use, thinking level), throttled, with no heartbeat, in typebox-free code. Unknown or stale data says so; `no-session` children get status only. No LLM call anywhere. Contract details: `.scratch/subagent-comms/design.md` section 0 (normative once ticket 01's ADR exists).

**Blocked by:** 01 (Record the tree-messaging design)

**Status:** ready-for-agent

- [ ] Fixtures cover: sequential and parallel tools, a long streaming reply, codemode with nested calls, compaction, a context edit, an operator branch move, a truncated last line, `no-session`, and a reload or resume generation change.
- [ ] Thinking blocks never appear; observed text sits under a runtime header as data.
- [ ] Polling: an unchanged status returns "unchanged since T"; the third unchanged call for one target in one turn ends the turn.
- [ ] Observation output counts against 32 KiB per task, then only roster lines are returned.
- [ ] The README states that observation shows tool arguments, which may contain secrets, within the same-user boundary.
- [ ] Startup cost measured; the state-file writer adds no heavy import to the child graph.
- [ ] Live test built from `scripts/live-test-common.mjs` (registered as a `test:*` script), feature on and off, with at least two of the user-named models from different families (`zai/glm-5.3:max`, `anthropic/claude-opus-5-5:high`, `openai/gpt-6.1-sol:high`, passed through `PI_SUBAGENT_LIVE_MODEL`, never hardcoded); parent and child session JSONL read and the outcome recorded in the handoff. Scenarios: observing a background child that runs a long command, and an interactive child.
- [ ] `npm run verify` passes on the final tree, and an independent reviewer approves the diff.
