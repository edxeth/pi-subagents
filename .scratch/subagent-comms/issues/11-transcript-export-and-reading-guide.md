# 11: Transcript export and reading guide

**What to build:** When status and steps are not enough, the parent asks for `detail: "transcript"` and gets a filtered export file of the child's session (active branch only; thinking and system material removed; each tool result capped with a marker) plus the path of a reading guide shipped as an editable skill file in the package. The guide explains the export format, efficient reading (ranges, grep, jq), and handing a big export to a throwaway reader subagent with a question. Contract details: `.scratch/subagent-comms/design.md` section 0 (normative once ticket 01's ADR exists).

**Blocked by:** 09 (Observe direct children)

**Status:** done

- [x] The export holds no thinking blocks and no system prompt material and follows the active branch.
- [x] The guide ships through the package manifest's skills entry and is referenced by path; check how Pi lists package skills and keep it out of every system prompt if Pi would list it.
- [x] Export files are removed at session end or by a size and age bound, and do not collide with the `no-session` cleanup or the worktree sweep.
- [x] Live test built from `scripts/live-test-common.mjs` (registered as a `test:*` script), feature on and off, with at least two of the user-named models from different families (`zai/glm-5.3:max`, `anthropic/claude-opus-5-5:high`, `openai/gpt-6.1-sol:high`, passed through `PI_SUBAGENT_LIVE_MODEL`, never hardcoded); parent and child session JSONL read and the outcome recorded in the handoff. Scenario: a parent uses the export to diagnose a failed child.
- [x] `npm run verify` passes on the final tree, and an independent reviewer approves the diff.

Resolution: done. Merge commit 7a14b9227 on feat/comms (src/session/transcript-export.ts, src/runtime/transcript-export-lifetime.ts, src/tools/subagent-transcript-export.ts, skills/pi-subagents-transcript-reading/SKILL.md under pi.skills with disable-model-invocation). Review: ~/.pi/artifacts/reviewer/comms-11-review-20261026-231355.md (APPROVE after one repair round, tree cbf37a99). Evidence: .scratch/subagent-comms/validation/11/ (live-outcomes.md and live-*.json for the pi -p runs with glm and opus on and off, round1 red/green and mutations, herdr-zai.txt and herdr-anthropic.txt, verify-7a14b9227.log: 2960 pass, 0 fail). Final adversarial reviews: comms-final-astra-20261027-021409.md and comms-final-fable-20261027-022424.md (both APPROVE, tree 1c7ffc665cc39b7b6c5a56840ad6eae858c9f606).
