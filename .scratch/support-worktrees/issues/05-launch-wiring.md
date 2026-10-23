# 05: Frontmatter field, global default, and launching into a child worktree

Label: ready-for-agent
Status: done (e99c19efb)
Blocked by: 02 (Ownership records, claim, and proof of stop), 03 (Create child worktrees, copy .worktreeinclude files, capture, and remove)

## Context

pi-subagents is a Pi extension that launches named subagents as separate Pi processes. This ticket is one slice of the child-worktree feature: a subagent whose agent definition sets `worktree: true` runs in its own Git worktree and hands back a branch; pi-subagents never writes the child's changes into the parent checkout.

Read these first, in this order: `AGENTS.md`, `README.md`, `.scratch/support-worktrees/plan.md` (v4, the design authority; decision numbers below refer to its section 5 and "AC" to its section 8), `docs/adr/0005-child-worktrees-hand-back-a-branch.md`, and the terms parent checkout, child worktree, launch snapshot, child branch, rescue branch, and integration in `GLOSSARY.md`. If this ticket, the plan, and the code disagree, stop and ask the maintainer before you deviate.

## Goal

Let an agent definition opt in, and launch its child inside a new child worktree.

## Plan decisions

1 (opt-in), 5 (root resolved once and passed to children), 13 (only the env the guard needs; the guard is ticket 08), 14 (outside a repository), 15 (working folder), 17 (nested children), 20 (artifacts).

## Scope

- `src/agents/definitions.ts`: parse `worktree: true|false` like the other boolean fields; `PI_SUBAGENT_WORKTREE=1` applies to agents without the field; `worktree: false` opts out.
- `src/launch/`: resolve the effective source cwd (after the agent's `cwd`), its repository, and its relative path; take the claim; take the launch snapshot; create the child worktree; start the child at `<worktree>/<relative path>` with the session-header cwd there, through the existing `forcedCwd` path; pass internal env for the worktree root, protected roots, parent checkout root, and top-level repository root; persist a `worktree` record in launch metadata (`src/launch/launch-metadata.ts`).
- `src/artifact-storage.ts`: project naming uses the top-level repository root from that env when present.
- Errors: `worktree: true` outside a repository or in a repository without commits fails with an error that names the folder; the global default alone runs the child in the parent's folder there.
- Out of scope: capture at run end (06), resume (07), guard (08).

## Acceptance criteria

- [ ] AC 5.
- [ ] A launched background child (fake mux backends, existing test support) starts in the worktree subfolder, and its session-header cwd is that folder; definitions, skills, and capabilities still resolve from the source cwd.
- [ ] A worktree child that may spawn launches its own worktree children with the inherited root, and their launch snapshot comes from its worktree.
- [ ] AC 11 (artifact naming two levels deep).
- [ ] A session launched before this change, without a `worktree` record, resumes and runs as before.

## Tests

Mirror the touched owners under `test/agents/`, `test/launch/`, and `test/artifacts/`.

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
