# Child worktrees hand back a branch from a launch snapshot

Status: accepted (2026-10-23)

An agent definition can run its child sessions in a child worktree (`worktree: true`, or `PI_SUBAGENT_WORKTREE=1` as the default for agents without the field). The child worktree starts from a launch snapshot of the parent checkout: its current files as Git records them, including uncommitted and untracked files, but not ignored files. When a run ends, pi-subagents commits the child's work to a child branch and hands that branch back. pi-subagents never writes a child's changes into the parent checkout. The parent session, another subagent, or the user integrates them with a generated command that applies the diff from the launch snapshot to the capture commit at the root of the parent checkout (`git -C <root> diff ... | git -C <root> apply ...`). LLM-as-a-Verifier uses the same mechanism: it hands back the winning attempt's branch, and it no longer stages the winner or requires a clean tree. Child worktrees live under the Pi agent directory (`$PI_CODING_AGENT_DIR/worktrees` or `~/.pi/agent/worktrees`), not next to the repository.

Starting from committed HEAD, as most agent tools do, hides the parent's uncommitted work from the child, and users of those tools reported it as a bug. Requiring a clean tree, as LLM-as-a-Verifier did, forces a commit before every delegation. Automatic integration into a checkout with uncommitted changes is where other tools lost work or produced confusing conflicts, and LLM-as-a-Verifier's compare-and-swap apply cannot serve parallel children: after the first child lands, the checkout has changes and every later apply fails. Integration therefore stays with the parent, which can delegate it to a subagent. The handoff names the launch snapshot and not only the branch, because `git merge` and `git cherry-pick` refuse to run when the parent has uncommitted changes in the files the child touched, while `git apply` of the diff from the launch snapshot applies on top of them and applies nothing when a hunk conflicts. The command is anchored at the checkout root and overrides user diff and apply settings, because a plain `git apply` from a subdirectory silently skips paths outside it.

## Considered options

- Automatic three-way integration (`git merge-tree --merge-base`, Git 2.40 or later) with a branch handed back only on conflict; or a per-agent choice between that and hand-back.
- A child worktree based on committed HEAD, or a clean-tree requirement.
- Worktree folders in the OS temp folder (often a size-limited tmpfs, and cleaned by the OS), inside the repository (they appear in `git status` and in the launch snapshot), or next to the repository (they can land inside folders other tools own, such as Herdr's worktree folder).
- Child work under hidden refs (`refs/pi-subagents/...`) instead of branches. Hidden refs would keep the work out of `git push --all` but not out of `git push --mirror`, and they hide it from the branch views that users and models rely on; branches with a warning were chosen.

## Consequences

- A child branch starts with a launch-snapshot commit that can hold the parent's uncommitted and untracked files. Integrating with `git merge` would commit that work into the parent's history, and pushing the branch (for example with `git push --all`) would publish it; the handoff gives the `git apply` command and warns against pushing.
- pi-subagents removes a child worktree folder only when the child's processes are proven gone and the child branch holds all of the folder's non-ignored content; ignored files in the folder are disposable. Otherwise it keeps the folder and reports it, so folders can be left behind on purpose.
- A subagent that integrates child branches must run without a worktree (`worktree: false`).
- Users of LLM-as-a-Verifier no longer find the winner staged in their working tree; runs started by an earlier version finish under the old rules.
