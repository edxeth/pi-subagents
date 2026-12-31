# Give a child its own copy of the code

Give a child a Git worktree, a separate folder with its own branch, when it edits code while you or other children work in the same repository. You or the parent then applies its changes to your files.

## Decide which children need a worktree

Without a worktree, a child edits your files directly. Children that run at the same time can overwrite your changes or each other's.

Skip the worktree for a child that only reads, and for one that applies the changes of other children, such as [`feature-lead`](examples/agents/feature-lead.md).

Even with worktrees turned on, a child edits your files directly outside a Git repository or on a branch with no commits. With `pi --no-session`, only agents with `session-mode: standalone` can launch, and they also edit your files directly. In each case the parent gets a warning.

A worktree separates files only. The child can still reach your other folders, the network, and your local database.

## Turn it on

The child's branch contains your uncommitted changes and untracked files. Never push it, and do not use `git push --all`, which pushes it too. Before you launch the child, add large or private untracked files to `.gitignore`.

Set this field in the agent definition, as the example agent [`worker`](examples/agents/worker.md) does:

```yaml
worktree: true
```

To use worktrees for every agent that does not set the field, start Pi like this:

```sh
PI_SUBAGENT_WORKTREE=1 pi
```

## Know what the child starts with

The child sees your files as they were at launch, uncommitted changes included. Apply one child's changes before you launch another that needs them.

- Files that Git ignores, such as `.env` and `node_modules/`, are missing unless you list them as shown below.
- Submodule folders are empty. For work in a submodule, use an agent with `worktree: false`.
- An `AGENTS.md` in a folder above your repository may not load, because the worktree is in another place.

## Copy ignored files with `.worktreeinclude`

List only the ignored files that a child needs. It gets copies, and its changes to them do not come back. A symbolic link to a file outside the repository stays a link, so the child can change the original.

Create `.worktreeinclude` at the top of your repository, with patterns like those in `.gitignore`:

```gitignore
node_modules/
```

## Apply the changes

The child's report has a section titled `Worktree handoff`. It names the child's branch, lists the changed files, and gives the command that applies them. You also get the changes of a child that failed or that you stopped.

Use that command instead of merging or cherry-picking the branch, which can contain your own uncommitted files.

Ask the parent to apply the changes:

```text
Show me the worker's changes. When I agree, apply them with the command from its report and run the tests.
```

You can also run the command yourself, exactly as written. The changes arrive uncommitted, next to your own. If one of them conflicts, the command applies nothing. Then make the edits by hand, or launch a new child, which starts from your current files.

If the title is `Worktree handoff: rescue`, the child switched away from its branch. The section names a second branch with the child's files and gives no command. Look at both branches before you take anything from them.

If the section says that the child changed the history of its branch, for example with `git reset`, it gives no command for those differences: applying them could delete your own uncommitted work. Look at the commits on the child's branch and take the changes you want by hand.

## Resume the child

Ask the parent to resume the child to build on the child's earlier changes. Launch a new child to use newer changes in your files.

The next report can give two commands, or fewer if the child changed the history of its branch. Run only one: "All runs" if you applied none of the child's earlier changes, or "This run" if you applied all of them. If you applied only some, compare the files and make the edits by hand.

## Recover work after Pi closed

If Pi closed or you switched sessions before the report arrived, start Pi in the repository again. Pi then saves the work of children that have stopped. List their branches:

```sh
git branch --list 'pi-subagents/*'
```

Resuming such a child to get its report can delete its branch. First save the work under a second branch name, and do not push that branch either. Replace `<child branch>` with the name from the list:

```sh
git branch saved-work '<child branch>'
```

The restarted parent no longer knows the child. Give it the first eight characters of the id at the end of the branch name. For the branch `pi-subagents/worker/11abf2d829fe`, type:

```text
Find the session file in ~/.pi/agent/sessions whose name contains 11abf2d8. Resume that child and get its report.
```

## Clean up

When a child ends, pi-subagents normally saves its work on the branch and deletes the worktree. The branch can then be the only copy of that work, and you cannot resume the child without it. Check the applied changes before you delete the branch:

```sh
git branch -D '<child branch>'
```

If a message says that a worktree was kept, the folder can hold the only copy of the child's work. Do not delete it with `rm`. Make sure that the child no longer runs, and copy the files you need to another place. Then run these commands with the folder from the message:

```sh
git worktree unlock '<folder>'
git worktree remove '<folder>'
```

If Git reports modified or untracked files, `--force` deletes them. Check your copy before you add it to the second command.
