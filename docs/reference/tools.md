# Slash commands and tools

Type the slash commands in Pi. Use the tool names in an agent definition to change what a child can do. The commands need at least one agent. After you [write an agent](../agent-definitions.md), run `/reload`.

## Slash commands

| Command | What it does | Guide |
| --- | --- | --- |
| `/subagents` | Shows running children, finished children, and your agents, and turns orchestrator mode on or off. | [See what your children are doing](../observing.md) |
| `/jobs` | Shows the background jobs of your session and its running children. | [Run commands in the background](../background-jobs.md) |
| `/swarm <task>` | Splits a large task among several children, or adds work to the active swarm. | [Split a large task with `/swarm`](../swarm-mode.md) |
| `/swarm` | Shows whether a swarm is active and where its board is. | [Split a large task with `/swarm`](../swarm-mode.md) |
| `/swarm stop` | Stops the swarm from starting new tasks. Running children keep working. | [Split a large task with `/swarm`](../swarm-mode.md) |
| `/auto-exit` | Type it in a child that stayed open because you typed there or pressed **Escape**. The child closes after its next answer. | [Launch and resume children](../launching.md) |

`/subagents` and `/jobs` open only in Pi's terminal interface. [Settings and files](settings.md#keybindings) lists their shortcuts.

## Tools

The model calls these tools for you, so ask in your own words, such as "stop auth-scout".

| Tool | What it does | Guide |
| --- | --- | --- |
| `subagent` | Launches children | [Launch and resume children](../launching.md) |
| `subagent_resume` | Gives a finished child more work | [Launch and resume children](../launching.md) |
| `subagent_kill` | Stops a running child | [Launch and resume children](../launching.md) |
| `subagent_status` | Shows what running children are doing | [See what your children are doing](../observing.md) |
| `subagent_message` | Sends a message to another running session | [Talk to a running child](../messaging.md) |
| `subagent_wait_answer` | Waits for the parent's answer. Only background children have it. | [Let a child ask its parent](../messaging.md#let-a-child-ask-its-parent) |
| `exec_command` | Runs a command in the background | [Run commands in the background](../background-jobs.md) |

A child has the first four only when the `spawning` field of its definition lets it launch children.

To take a tool away from an agent, name it in `deny-tools`. To let an agent run background jobs, name `bash` and `exec_command` in `tools`. The other tools in this table need no entry there. [Choose what a child can use](../child-capabilities.md) covers all other tools.
