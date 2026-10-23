# 04: Handoff block and integration command

Label: ready-for-agent
Status: done (9caf3509e)
Blocked by: 03 (Create child worktrees, copy .worktreeinclude files, capture, and remove)

## Context

pi-subagents is a Pi extension that launches named subagents as separate Pi processes. This ticket is one slice of the child-worktree feature: a subagent whose agent definition sets `worktree: true` runs in its own Git worktree and hands back a branch; pi-subagents never writes the child's changes into the parent checkout.

Read these first, in this order: `AGENTS.md`, `README.md`, `.scratch/support-worktrees/plan.md` (v4, the design authority; decision numbers below refer to its section 5 and "AC" to its section 8), `docs/adr/0005-child-worktrees-hand-back-a-branch.md`, and the terms parent checkout, child worktree, launch snapshot, child branch, rescue branch, and integration in `GLOSSARY.md`. If this ticket, the plan, and the code disagree, stop and ask the maintainer before you deviate.

## Goal

Generate the text a parent receives after a worktree child's run: what changed, and the exact command that integrates it.

## Plan decisions

3 (hand back a branch), 4 (handoff text).

## Scope

- New `src/worktree/handoff.ts`: the decision 4 block from a capture result and the record: branch, launch snapshot, capture commit, diffstat, the anchored command with the root shell-quoted, the resumed-run range, the rescue block, the notes, and "no changes"; plus the answer whether the branch may be deleted (only when no handoff with changes was ever delivered for the child).
- Out of scope: attaching the block to results (ticket 06).

## Acceptance criteria

- [ ] AC 3: the test runs the exact generated command text from a subdirectory of a parent checkout with `diff.relative=true`, `diff.context=0`, `diff.submodule=diff`, `apply.whitespace=fix`, and `apply.ignoreWhitespace=change` set, and with spaces and quotes in the root path; the touched paths end byte-equal to the capture tree, and parent changes outside the patch context stay.
- [ ] AC 4: a first run that changed nothing yields "no changes" and allows branch deletion; a resumed run that reverts work already handed back reports its own range and keeps the branch.
- [ ] A rescue block has no apply command; the next run's own range starts at the last capture on the child branch.
- [ ] Every block names the branch, warns not to push it, and says that deleting it ends resume.

## Tests

`test/worktree/handoff.test.ts`.

## Rules

- Follow `AGENTS.md`: ownership-based layout, `src/` files under 600 lines, tests under `test/` mirrored by ownership and registered in `test/test.ts`, identical behavior on Linux and macOS, no new dependencies without asking the maintainer.
- `src/worktree/` must not import Pi packages: the detached VF supervisor imports it.
- Git calls made by the parent process are asynchronous.
- Test first. Use real `git` in temporary repositories with `GIT_CONFIG_GLOBAL=/dev/null` and `GIT_CONFIG_NOSYSTEM=1`, so user configuration cannot change results. Process cases use fixture processes that the test starts and stops, never a model.
- Do not edit `README.md`; ticket 11 documents the feature.
- In a checkout without `node_modules`, run `bun install` first.

## Done when

- Every acceptance criterion above holds and has a test.
- `npm run verify` passes.
- The global workflow in `~/.pi/agent/AGENTS.md` was followed: test-first, final checks, and an approving clean-context review of the whole diff.
- The work is committed on `feat/support-worktrees` (read the commit skill first), and this ticket's `Status:` line says `done` with the commit id.
