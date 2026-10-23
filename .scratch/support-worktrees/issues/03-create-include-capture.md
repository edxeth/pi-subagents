# 03: Create child worktrees, copy .worktreeinclude files, capture, and remove

Label: ready-for-agent
Status: in progress (include.ts and capture.ts landed in 1ab306efc; create.ts pending)
Blocked by: 01 (Worktree core), 02 (Ownership records, claim, and proof of stop)

## Context

pi-subagents is a Pi extension that launches named subagents as separate Pi processes. This ticket is one slice of the child-worktree feature: a subagent whose agent definition sets `worktree: true` runs in its own Git worktree and hands back a branch; pi-subagents never writes the child's changes into the parent checkout.

Read these first, in this order: `AGENTS.md`, `README.md`, `.scratch/support-worktrees/plan.md` (v4, the design authority; decision numbers below refer to its section 5 and "AC" to its section 8), `docs/adr/0005-child-worktrees-hand-back-a-branch.md`, and the terms parent checkout, child worktree, launch snapshot, child branch, rescue branch, and integration in `GLOSSARY.md`. If this ticket, the plan, and the code disagree, stop and ask the maintainer before you deviate.

## Goal

Create a child worktree from a launch snapshot under the claim, copy the listed ignored files, and later capture its work and remove it only when that is provably safe.

## Plan decisions

8 (fully saved), 9 (capture and removal), 12 (ignored files), 18 (rescue branch names), 19 (submodules).

## Scope

- New `src/worktree/create.ts`: under the claim, `git worktree add --lock --reason pi-subagents -b <child branch> <folder> <snapshot>`; write `record.json` before returning; copy `.worktreeinclude` files; check that no copied entry shows as untracked. If anything fails before a child runs, remove what this call created (folder, registration, branch, records) and report the cause.
- New `src/worktree/include.ts`: decision 12. Per-file intersection of the two `git ls-files` listings, NUL-separated, without `--directory` (a whole folder may be copied when every file in it qualifies); `fs.copyFile` with `COPYFILE_FICLONE`, modes kept; symlinks copied as links and, after all copies are made, resolved from their new place lexically and through link chains, and rejected when they land in a protected root (relative, absolute, or dangling); errors that name the path.
- New `src/worktree/capture.ts`: decision 9 for a stopped child under the claim: capture through a private index with the decision 2 rules, compare-and-swap of the child branch, `git read-tree <capture>`, the decision 8 checks, then `git worktree unlock` and `git worktree remove` without `--force`; the rescue-branch path; a result that says removed, kept (with the reason), or rescued. Never delete recursively.
- Out of scope: deciding in the runtime that a child stopped (ticket 06); the handoff text (ticket 04).

## Acceptance criteria

- [ ] AC 2, including a working npm-style link: a script reached through a relative `.bin` link that requires `../lib/...` still runs from the copy; relative, absolute, and dangling links that resolve into a protected root are rejected.
- [ ] AC 8 at unit level: a normal stop with edited tracked, flagged, and untracked files is captured and removed. These keep the folder with a reason: files in a gitlink folder, a nested repository, a dirty submodule, sparse checkout in the child, a refused removal, and a child on a user branch (that branch unchanged, a rescue branch created).
- [ ] Removal never uses `--force` and never deletes recursively.

## Tests

`test/worktree/create.test.ts`, `test/worktree/include.test.ts`, `test/worktree/capture.test.ts`.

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
