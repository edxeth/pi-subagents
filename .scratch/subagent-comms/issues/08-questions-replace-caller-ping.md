# 08: Questions replace caller_ping

**What to build:** A child asks its parent a blocking question with `kind: "question"`. When the parent cannot answer live (a print-mode parent, a parent in a sync wait for this child, or no parent process), the run ends at once as "needs input", exactly as `caller_ping` did: `terminate: true` plus the 750 ms forced-exit backstop, suppressed on operator takeover. When the parent can answer live, the child keeps working, the reply arrives as a steer, and a question still open when the run ends makes it end as "needs input". Then `caller_ping` is removed. Includes: one open question at a time; the outcome precedence of the ADR (the open-question check runs first at the end of a run, behind the takeover guard; `subagent_done` with an open question ends as "needs input"; a reply marks its question answered when claimed; the timeout wrap-up run gets no message tool; the places where a ping outranks a timeout kill stay unchanged); worktree handoff notes on the async and sync result paths; version 3.0.0 in `package.json` (local only, nothing pushed, no alias); README "Child lifecycle" and a migration note; the user's `~/.pi/agent/agents/worker.md` and `browser-checker.md` changed to use the question kind instead of `caller_ping` (approved by the user; change them without asking); Pi devDependencies and `bun.lock` aligned with the Pi release under test (AGENTS.md rule). Contract details: `.scratch/subagent-comms/design.md` section 0 (normative once ticket 01's ADR exists).

**Blocked by:** 04 (Child messages its parent), 05 (Mail survives crashes, Escape and reloads), 06 (Context and loop limits)

**Status:** ready-for-agent

- [ ] Every row of the ADR precedence table has a test that proves its winner.
- [ ] A question batched with another tool: the ask-and-end path still ends the run through the backstop; the live path does not stop useful work.
- [ ] A timeout kill is never reported as "needs input".
- [ ] A resume with the answer continues the child; the worktree note appears with the "needs input" result.
- [ ] `caller_ping` is no longer registered; its references in source, tests, scripts and README are removed or migrated; `deny-tools: caller_ping` is documented as having no effect.
- [ ] Live test built from `scripts/live-test-common.mjs` (registered as a `test:*` script), feature on and off, with at least two of the user-named models from different families (`zai/glm-5.3:max`, `anthropic/claude-opus-5-5:high`, `openai/gpt-6.1-sol:high`, passed through `PI_SUBAGENT_LIVE_MODEL`, never hardcoded); parent and child session JSONL read and the outcome recorded in the handoff. Scenarios: a question while the parent is idle, while it sync-waits, and from an interactive auto-exit child.
- [ ] First-release check: tickets 02 to 08 are done and `npm run verify` passes on that tree.
- [ ] `npm run verify` passes on the final tree, and an independent reviewer approves the diff.

Not started (2026-10-27, orchestrator): blocked by ticket 02 (marked blocked after its third review round; see its Blocker line), directly or through tickets 05 and 08. The merged first slice (tickets 01, 03, 04, 06, 07, 09, 11) is at feat/comms 1e8e91aa7.
