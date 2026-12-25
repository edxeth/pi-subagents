# src/worktree/lifecycle/AGENTS.md

- `src/worktree/lifecycle/worktree-child-hooks.ts` reaches `src/worktree/lifecycle/worktree-child.ts` only through its dynamic import, so a child without a worktree never loads Git, `ps` or record code.
- A worktree child's id is the short form of the random id in its session file name: the worktree exists before the session header is written, and a resume recomputes the id from that name.
- The worktree env is part of the child launch contract (`childLaunchEnv` in `src/launch-contract/child-launch-env.ts`), which is applied after frontmatter `env` and `launchEnv`, and `deny-env` filters only the parent env, so nothing can replace or drop it; a non-worktree child gets blank per-child values (`noOwnWorktree` in `src/worktree/lifecycle/worktree-launch.ts`) so it never acts on its parent's worktree.
