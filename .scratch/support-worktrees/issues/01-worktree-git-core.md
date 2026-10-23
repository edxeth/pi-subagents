# 01: Worktree core: Git runner, paths, and launch snapshot

Label: ready-for-agent
Status: done (07eed40b1)
Blocked by: none

## Context

pi-subagents is a Pi extension that launches named subagents as separate Pi processes. This ticket is one slice of the child-worktree feature: a subagent whose agent definition sets `worktree: true` runs in its own Git worktree and hands back a branch; pi-subagents never writes the child's changes into the parent checkout.

Read these first, in this order: `AGENTS.md`, `README.md`, `.scratch/support-worktrees/plan.md` (v4, the design authority; decision numbers below refer to its section 5 and "AC" to its section 8), `docs/adr/0005-child-worktrees-hand-back-a-branch.md`, and the terms parent checkout, child worktree, launch snapshot, child branch, rescue branch, and integration in `GLOSSARY.md`. If this ticket, the plan, and the code disagree, stop and ask the maintainer before you deviate.

## Goal

Create the Pi-free core that later tickets build on: an asynchronous Git runner, worktree paths and names, and the launch snapshot.

## Plan decisions

2 (launch snapshot), 5 (root and folder names; passing the root to children is ticket 05), 14 (outside a repository), 15 (repository and relative path of the effective source cwd), 18 (names).

## Scope

- New `src/worktree/git.ts`: runs Git without a shell, asynchronously, with a fixed safe configuration (no pager, no color, no external diff or textconv, the explicit status options of decision 8). It drops inherited `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, and `GIT_COMMON_DIR` unless a call sets them. Errors name the Git command, the folder, and Git's stderr.
- New `src/worktree/paths.ts`: the worktree root (`PI_SUBAGENT_WORKTREE_DIR`, else `<agent dir>/worktrees`, where the agent dir follows `getAgentConfigDir()`); the repository key `<repo>-<hash>` from the real path of the Git common dir; child folder and branch names; protected roots from `git worktree list --porcelain` (given path, real path, `~/` form); the check that the root is not inside any checkout of the repository; the top-level folder and relative path for a cwd.
- New `src/worktree/snapshot.ts`: the decision 2 routine as one function that takes a checkout and returns the snapshot commit (HEAD when nothing differs). The parent checkout's index and files are never touched. Tickets 03 and 06 reuse it for child worktrees.
- Out of scope: creating worktrees, records, launch wiring.

## Acceptance criteria

- [ ] AC 1 at unit level: staged, unstaged, untracked, and flagged files (present and deleted on disk) are in the snapshot; ignored files are not; the parent's index file and working files are byte-identical before and after.
- [ ] A linked-worktree parent works (the index path comes from `git rev-parse --git-path index`).
- [ ] Works with no Git identity configured.
- [ ] Sparse checkout enabled: an error that says it is not supported.
- [ ] Outside a repository, and in a repository without commits: distinct errors that name the folder.
- [ ] A root inside any checkout of the repository: an error that suggests `PI_SUBAGENT_WORKTREE_DIR`.
- [ ] Paths compare by real path; a test simulates macOS `/var` and `/private/var` with a symlinked temporary folder.

## Tests

`test/worktree/snapshot.test.ts` and `test/worktree/paths.test.ts`.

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
