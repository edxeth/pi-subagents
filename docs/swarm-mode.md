# Swarm mode

Swarm mode asks the parent to lead one task with several children in parallel.

The parent, called the lead here, keeps its own tools and system prompt. It gets instructions for this one task and a board file that holds the plan.

## Start a swarm

Type `/swarm` and the task in the session that should lead:

```text
/swarm Implement the five modules in src/ so that every test passes. Do not change a test file.
```

Pi confirms that swarm mode is on and shows the path of the board. The lead then works in this order:

1. It looks at the code until it can list the separate tasks.
2. It says how many children it will use and why.
3. It adds one row per task to the board.
4. It launches the tasks that do not wait for another task.
5. When a child reports, it updates the row and launches the tasks that can start now.
6. It checks the combined result and reports what passed, failed, or was dropped.

If the task does not split, the lead says so and uses one child.

You can also agree on a plan first and then type `/swarm go`. The lead takes the task from the conversation, and asks you when the goal is unclear.

To run a swarm without the interactive Pi, pass the command to print mode:

```bash
pi -p "/swarm Implement the five modules in src/ so that every test passes."
```

Print mode prints only the lead's answer, not the confirmation or the path of the board. Look for the board in [its folder](#follow-the-board-and-the-results).

## Give the lead suitable agents

The lead chooses from your [agent definitions](agent-definitions.md). An agent suits a swarm when it does not make the lead wait and ends by itself. For code changes, also give it its own [child worktree](worktrees.md):

```yaml
mode: background
worktree: true
```

[`worker`](examples/agents/worker.md) is a whole definition with these fields.

Avoid `async: false`, because the lead then waits for the child. Avoid interactive agents that you must close yourself, because each one holds a slot until its pane closes. See the [frontmatter reference](reference/frontmatter.md) for each field.

## Follow the board and the results

Each swarm has its own folder under the [agent dir](reference/settings.md#agent-dir), outside your repository:

```text
<agent dir>/cache/pi-subagents/projects/<project>/sessions/<session id>/swarm/<n>/
	board.md
	results/
```

`<n>` counts the swarms of the session. [`PI_SUBAGENT_CACHE_DIR`](reference/environment-variables.md) moves the cache folder.

The board is a Markdown table. Each row holds a task, its files, the tasks it waits for, the agent, the child, the state, and the result. The state is one of these words:

| State | Meaning |
| --- | --- |
| `todo` | Not started. |
| `running` | A child works on it. |
| `done` | Finished. |
| `failed` | The attempt failed. The lead tries once more with a changed task. |
| `dropped` | Given up, with the reason. |

Open the board at any time to see the progress. Type `/swarm` alone to see whether a swarm is active and where its board is. Leave the edits to the lead. If you ask for a different plan, the lead changes the board.

The lead asks each child to write its full result to `results/<child name>.md` and to reply with a short summary. A child without a tool that writes files can only report in its reply.

pi-subagents does not delete these files. You can delete them when you no longer need them. A swarm turns off when its board is gone.

To watch the children themselves, see [observing children](observing.md).

## Add work to a running swarm

Type the request as an ordinary message or as `/swarm <task>`. Both reach the lead of the active swarm, which adds the work to the same board. You can do this while the lead is busy.

The lead adds other work only when your goal needs it. It lists optional improvements in its final report.

## Combine a swarm with a skill

Put a skill command or a prompt template right after `/swarm`. Pi expands it as if you had typed it alone:

```text
/swarm /skill:code-review Review the changes on this branch.
```

The steps, limits, and completion criteria of the skill take precedence over the instructions of the swarm. This also works for a request that you add to a running swarm.

## Stop or finish a swarm

A swarm ends by itself when every row is `done` or `dropped` and no child or background job of the lead still runs. Pi tells you that the swarm is finished.

If the lead ends its turn with open rows and nothing runs, Pi asks it to go on. Pi asks once for each state of the board. If the lead stops there again, Pi warns you and the swarm stays on. Give it more work or stop it.

Pi does not ask after you press Escape or after a run that ended with an error. Send a message when you want the lead to go on.

To end a swarm early, type `/swarm stop`. The lead starts no new tasks. Children that already run keep running, and you can stop them in [`/subagents`](observing.md).

If Pi warns that it cannot read the board, ask the lead to repair the table. The swarm cannot end by itself until the table is readable.

## Continue after a restart

The swarm belongs to the saved session. It stays on after `/reload`, after a compaction, and when you reopen the session with `pi -c`. Reopening does not start the lead, so send a message such as `go on`.

A `/fork` or `/clone` of the session starts without a swarm.

## Set how many children run at once

The lead runs at most 16 children at once, and fewer when tasks depend on each other. To change the limit, see [child capabilities](child-capabilities.md#set-limits-for-every-agent).

An agent that uses [LLM-as-a-verifier](llm-as-a-verifier.md) takes one slot for each attempt.

## Fix a swarm that does not start

`/swarm` creates nothing when it refuses. The message names the cause, such as one of these:

| Cause | What to do |
| --- | --- |
| [Orchestrator mode](orchestrator-mode.md) is on | Turn it off. The lead needs its own tools. |
| The session is not saved | Start Pi without `--no-session`. |
| The cache folder is inside a checkout of your repository | Set `PI_SUBAGENT_CACHE_DIR` to a folder outside every checkout. |

In `pi -p`, a refusal prints no message, and the command exits with code 0.

The command does not exist in a child. Only a session that you start yourself can lead a swarm.
