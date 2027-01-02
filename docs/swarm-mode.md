# Split a large task with `/swarm`

Use a swarm when children can work on independent parts of one large task. The parent splits the task, runs several children at once, and checks the combined result.

## Choose suitable agents

You need at least one agent. After you [write an agent](agent-definitions.md), run `/reload`.

Use agents that run in the background. If they change code, also [give each child its own copy of the code](worktrees.md), so that children do not overwrite each other's work. The parent applies the changes of each child to your files. [`worker`](examples/agents/worker.md) is a complete example.

Avoid agents with `async: false`, because the parent can do nothing else until they finish.

## Start a swarm

Type `/swarm` and the task:

```text
/swarm Implement the five modules in src/ so that every test passes. Do not change a test file.
```

Pi shows the path of the board, a file with one row for each task. The parent keeps the board up to date and ends with a report of what passed and what failed. If the task does not split, it may do the work itself.

To plan first, discuss the task with Pi and then type `/swarm go`.

To run a skill as a swarm, put its command after `/swarm`. The parent then follows the steps of the skill:

```text
/swarm /skill:code-review Review the changes on this branch.
```

To stop early, type `/swarm stop`. The parent starts no new tasks. Children that already run keep running until they finish or you stop them in `/subagents`.

In a script, use `pi -p "/swarm <task>"`. It prints only the final answer. If Pi refuses to start the swarm, it prints no answer and still exits with code 0. To see the reason, open Pi and type `/swarm <task>`.

## Follow the progress

Type `/swarm` to see where the board is, and open the file at any time. Each task is `todo`, `running`, `done`, `failed`, or `dropped`. The parent tries a failed task once more, then drops it and gives the reason.

To change the board, ask the parent instead of editing the file. On the board and in Pi's messages, `lead` means the parent.

Send more work as a normal message, even while the parent works.

The `results` folder beside the board holds the full reports of children that can write files. Deleting the board ends the swarm, so keep it until Pi says that the swarm is finished. Pi leaves the board and the reports for you to delete.

## Finish or continue

Pi tells you that the swarm is finished when every task is `done` or `dropped` and nothing runs.

If tasks are left and nothing runs, Pi asks the parent to go on. If you [stopped a child](observing.md#stop-a-child) with **Don't wake**, the swarm can wait for you instead. Send `go on` to continue it. If the parent stops again without progress, Pi warns you. Tell the parent what to do, or type `/swarm stop`.

A swarm stays on when you press **Escape** or close Pi. If you closed Pi, run `pi -r` and select the session. Send `go on` to continue.

If Pi cannot read the board, it asks the parent to repair it. If nothing runs and the swarm does not finish, tell the parent to check the board, or type `/swarm stop`.

## If a swarm does not start

If [orchestrator mode](orchestrator-mode.md) is on, turn it off, because it takes away tools that a swarm needs. If you started Pi with `--no-session`, start it without that option, because a swarm needs a saved session.
