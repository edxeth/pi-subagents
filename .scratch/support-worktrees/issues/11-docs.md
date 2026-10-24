# 11: Document child worktrees

Label: ready-for-agent
Status: done (a80dad457)
Blocked by: 01 to 10

## Context

pi-subagents is a Pi extension that launches named subagents as separate Pi processes. This ticket is one slice of the child-worktree feature: a subagent whose agent definition sets `worktree: true` runs in its own Git worktree and hands back a branch; pi-subagents never writes the child's changes into the parent checkout.

Read these first, in this order: `AGENTS.md`, `README.md`, `.scratch/support-worktrees/plan.md` (v4, the design authority; decision numbers below refer to its section 5 and "AC" to its section 8), `docs/adr/0005-child-worktrees-hand-back-a-branch.md`, and the terms parent checkout, child worktree, launch snapshot, child branch, rescue branch, and integration in `GLOSSARY.md`. If this ticket, the plan, and the code disagree, stop and ask the maintainer before you deviate.

## Goal

Document the finished feature so users can enable, use, and clean up child worktrees.

## Scope

- `README.md`: the frontmatter table row for `worktree`; the environment variables `PI_SUBAGENT_WORKTREE` and `PI_SUBAGENT_WORKTREE_DIR`; a "Child worktrees" section (what happens on launch; the handoff and how to integrate it; an integrating subagent needs `worktree: false`; cleanup and the leftover sweep; `.worktreeinclude`; the guard and its limits; unsupported cases: sparse checkout, submodules, nested repositories; Git filters and hooks; context-file differences; the push warning; the minimum Git version for `worktree add --lock --reason`); the LLM-as-a-verifier section (steps 1 and 3, the resume note); the resume section.
- Check `GLOSSARY.md` and ADR 0005 against the implementation; fix drift and report it.

## Acceptance criteria

- [ ] Every user-facing name, default, error message, and limit in the README matches the code.

## Done when

- Every acceptance criterion above holds and has a test.
- `npm run verify` passes.
- The global workflow in `~/.pi/agent/AGENTS.md` was followed: test-first, final checks, and an approving clean-context review of the whole diff.
- The work is committed on `feat/support-worktrees` (read the commit skill first), and this ticket's `Status:` line says `done` with the commit id.
