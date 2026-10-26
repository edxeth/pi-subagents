# 11: Transcript export and reading guide

**What to build:** When status and steps are not enough, the parent asks for `detail: "transcript"` and gets a filtered export file of the child's session (active branch only; thinking and system material removed; each tool result capped with a marker) plus the path of a reading guide shipped as an editable skill file in the package. The guide explains the export format, efficient reading (ranges, grep, jq), and handing a big export to a throwaway reader subagent with a question. Contract details: `.scratch/subagent-comms/design.md` section 0 (normative once ticket 01's ADR exists).

**Blocked by:** 09 (Observe direct children)

**Status:** ready-for-agent

- [x] The export holds no thinking blocks and no system prompt material and follows the active branch.
- [x] The guide ships through the package manifest's skills entry and is referenced by path; check how Pi lists package skills and keep it out of every system prompt if Pi would list it.
- [x] Export files are removed at session end or by a size and age bound, and do not collide with the `no-session` cleanup or the worktree sweep.
- [x] Live test built from `scripts/live-test-common.mjs` (registered as a `test:*` script), feature on and off, with at least two of the user-named models from different families (`zai/glm-5.3:max`, `anthropic/claude-opus-5-5:high`, `openai/gpt-6.1-sol:high`, passed through `PI_SUBAGENT_LIVE_MODEL`, never hardcoded); parent and child session JSONL read and the outcome recorded in the handoff. Scenario: a parent uses the export to diagnose a failed child.
- [ ] `npm run verify` passes on the final tree, and an independent reviewer approves the diff.
