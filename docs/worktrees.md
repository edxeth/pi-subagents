# Child worktrees

A child worktree is a separate copy of the repository's files on its own branch. The parent checkout is the Git working tree that the parent works in.

## Decide when to use one

By default a child edits files in the parent's folder. Two children that run at the same time can then overwrite each other's work, or yours. A child with a worktree hands back its branch when the run ends, and nothing in the parent checkout has changed.

- Use a worktree for children that edit code while the parent or another child also edits.
- Skip it for children that only read, and for the child that must edit the parent checkout directly.

A worktree separates files only. It is not a sandbox. The child can still reach paths outside its worktree, the network, and shared services such as a local database.

## Turn it on

Set `worktree: true` in the agent definition:

```yaml
worktree: true
```

The [`worker` example](examples/agents/worker.md) is a whole definition that uses it.

To use worktrees for every agent that has no `worktree` field, start Pi with the environment variable:

```sh
PI_SUBAGENT_WORKTREE=1 pi
```

An agent with `worktree: false` still works in the parent checkout. No launch parameter turns worktrees on or off.

See the [frontmatter reference](reference/frontmatter.md) for the field and the [environment variable reference](reference/environment-variables.md) for `PI_SUBAGENT_WORKTREE` and `PI_SUBAGENT_WORKTREE_DIR`.

## What the child starts with

The child starts from a launch snapshot of the parent checkout. You do not have to commit first.

| In the parent checkout at launch | In the child worktree |
| --- | --- |
| Committed files | Present |
| Staged, unstaged, and untracked changes | Present |
| Ignored files, such as `.env` or `node_modules/` | Missing, unless `.worktreeinclude` lists them |
| Submodules and nested repositories | Empty or missing |

Later edits in the parent checkout do not reach a running child. The child works on the branch `pi-subagents/<agent>/<child id>` and may commit there. You get its uncommitted work too. The handoff names the exact branch. The id in the branch name is not the id from the launch result.

Pi loads context files such as `AGENTS.md` from the child's folder and the folders above it. An `AGENTS.md` in a folder above your repository usually does not load, because the worktree lives in the [pi-subagents cache folder](reference/settings.md).

## Copy ignored files with .worktreeinclude

Create `.worktreeinclude` at the top level of the parent checkout and list the ignored files that a child needs, in `.gitignore` syntax:

```gitignore
.env
.env.local
node_modules/
```

pi-subagents copies a file only when this list matches it and Git ignores it. The child gets copies, and its changes to them are never handed back.

The launch fails when a listed file cannot be read, or when a listed symbolic link points into another checkout of the repository.

## Bring the changes into the parent checkout

When the run ends, pi-subagents commits the child's files to the child branch. The parent receives the child's report with a handoff block after it. The block also comes after a timeout, an error, or a kill. This example is shortened:

````md
## Worktree handoff

- Child branch: `pi-subagents/worker/3f2a9c1d7e04`
- Launch snapshot: `b6f7fa6ce87261e90d5d3e79234732c0d80377be`
- Capture commit: `7fc63d2d744bbf3b08bb58472e3440fef16bf8c9`

Changes from the launch snapshot to the capture commit:

```text
 src/auth.ts    | 2 +-
 src/session.ts | 1 +
 2 files changed, 2 insertions(+), 1 deletion(-)
```

To integrate them into the parent checkout, run this command exactly as written (it works from any folder):

```sh
git -C '/home/me/project' diff ... | git -C '/home/me/project' apply ...
```
````

The parent model integrates the changes, or you do:

1. Read the changes. For the example, run `git diff b6f7fa6 7fc63d2` in the repository.
2. Run the command from the block exactly as written. It leaves the child's changes uncommitted in the parent checkout, on top of your own uncommitted work.
3. Run `git status` and your tests.
4. Delete the branch with `git branch -D <child branch>` when you no longer need to resume the child.

If a change conflicts, the command applies nothing. Check `git status`, then make the conflicting edits by hand from the diff.

When the child changed nothing, the block says so and has no command.

### Handle child branches safely

- Do not use `git merge` or `git cherry-pick` on a child branch. The branch can start with a commit that holds your uncommitted files, and a merge puts that commit into your history.
- Never push a child branch. It can hold uncommitted and untracked files that you never meant to publish. `git push --all` and `git push --mirror` push child branches too.
- Integrate one child's changes before you launch a child that needs them. A new worktree starts with the parent checkout's files at launch.
- Keep the branch until you have checked the result. The branch holds the only copy of the child's work once the folder is gone.

### Let a child integrate

The integrating child must run in the parent checkout, so set this field in its agent definition:

```yaml
worktree: false
```

Put the full handoff blocks in its task. Tell it to run the commands one at a time, exactly as written, with `git status` and the tests after each one. Run one integrating child at a time.

## Resume a worktree child

Resume the child as usual with `subagent_resume`. See [Launching](launching.md). The child continues on its own branch with its earlier work. pi-subagents creates the folder again when it was removed.

A child that handed back changes does not get newer changes from the parent checkout when it resumes. Launch a new child when the work depends on them. If pi-subagents deleted the branch because the child changed no file, the child starts from a new launch snapshot.

The next handoff can show two commands. Run only one of them:

| Parent checkout | Command to run |
| --- | --- |
| Holds none of this child's earlier changes | The one under "All runs" |
| Already holds the earlier handoffs' changes | The one under "This run" |

You cannot resume a child after you deleted a branch that handed back changes. Launch a new child instead.

## Clean up branches and folders

pi-subagents removes the worktree folder after the run when the child branch holds all of its work. Ignored files in the folder are deleted with it. The branch stays until you delete it, with one exception. If the child changed no file in any of its runs, pi-subagents deletes the branch too.

List the child branches that are left:

```sh
git branch --list 'pi-subagents/*'
```

A folder stays when removal could lose work or when the child may still run. The result then says `The child worktree <folder> was kept` and gives the reason.

After a crash, start Pi in the repository again. pi-subagents then saves the work of stopped children to their branches and shows a notice for each child it saved or kept. To get a handoff for saved work, resume the child.

To remove a kept folder yourself:

1. Make sure that no process of the child still runs.
2. Save what you need from the folder.
3. Run these commands in the repository:

```sh
git worktree unlock '<folder>'
git worktree remove '<folder>'
```

If Git refuses to remove the folder, it still holds files that are not on the branch. Copy out what you need, delete those files, then try again. Do not delete worktree folders with `rm`. A kept folder can hold work that is on no branch, and `rm` gives no warning.

If the block is titled "Worktree handoff: rescue", the child switched away from its branch. Its work is on the rescue branch that the block names, and there is no command to run. Inspect that branch before you take anything from it.

## Cases that do not work

In three cases the child runs without a worktree. It then edits its normal working folder directly, and the parent gets a warning and no handoff:

- The folder is not inside a Git repository.
- The current branch has no commits yet.
- The parent has no session file, for example under `pi --no-session`.

In these cases the launch fails:

- The parent checkout uses sparse checkout. Run `git sparse-checkout disable` first.
- The folder for worktrees lies inside a checkout of the same repository. Set `PI_SUBAGENT_WORKTREE_DIR` to a folder outside every checkout.
- Git cannot read the repository, or the agent's `cwd` does not exist.
- Git is older than 2.36.

Plan around these limits:

- Work inside a submodule or a nested repository is not handed back. Run such a child with `worktree: false`.
- Do not combine worktrees with [`parent-close-policy: continue`](launching.md). If the parent exits first, no handoff arrives. After the child ends, start Pi in the repository again to save its work to the branch.
- Every launch copies large untracked files into the repository's Git objects. Add such files to `.gitignore`.
- Your `post-checkout` hook and filters such as Git LFS run for every new worktree, so slow ones delay each launch.
