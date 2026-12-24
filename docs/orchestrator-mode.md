# Orchestrator mode

Orchestrator mode turns the parent into a session that can only delegate.

A model that can do the work itself often does it, and fills its context with file contents and command output. Orchestrator mode takes the work tools away, so the parent plans, delegates, and combines the results.

## Decide whether you need it

Use orchestrator mode when a whole conversation is coordination:

- several independent research questions
- changes in several places that different children can make
- repeated rounds of implementation and independent review

Stay in a normal session for a small change or a quick question about the code. An orchestrator must launch a child even to read one file.

If the parent should also read, edit, and run commands while children work, use [swarm mode](swarm-mode.md). The two modes do not combine: `/swarm` refuses to start in orchestrator mode.

## Turn it on or off in a session

1. Type `/subagents` or press `Alt+S`.
2. Press the right arrow key until you reach the **Orchestrator** tab.
3. Select one of the session actions and press Enter.

| Action | Result |
| --- | --- |
| **Enable in this session** or **Disable in this session** | Switches now and keeps the conversation. |
| **Start a fresh orchestrator session** or **Start a fresh normal session** | Asks you to confirm, then opens an empty conversation in the other mode. The old one stays available through `/resume`. |

The switch is unavailable while the parent works, while children run, or while messages are queued. Wait for them to finish or stop them, then switch.

Pi saves the mode with the conversation. When you reopen the conversation, the mode is the same as when you left it.

You can change the `Alt+S` key. See [settings](reference/settings.md).

## Set the default for new conversations

To start one new conversation in orchestrator mode, set the environment variable:

```bash
PI_ORCHESTRATOR_MODE=1 pi
```

To make it the default for every new conversation, select **Default for new sessions** in the **Orchestrator** tab and press Enter. This saves `orchestratorDefault` in [`pi-subagents.json`](reference/settings.md).

A changed default or variable does not affect a conversation that you reopen. To switch that conversation, use the session actions. For the values of the variable, see [environment variables](reference/environment-variables.md#orchestrator-mode).

## What changes

The **Orchestrator** tab shows `Orchestrator: On`.

The parent keeps only these [tools](reference/tools.md):

- `subagent`
- `subagent_resume`
- `subagent_kill`
- `subagent_message`
- `subagent_status`

All other tools are gone, including `read`, `bash`, `edit`, `write`, `exec_command`, and the tools of other extensions. They come back when you turn the mode off.

The parent also gets another system prompt. Your `AGENTS.md`, the list of skills, and the path of the working directory are not in it. Your `APPEND_SYSTEM.md` is.

Put rules that the orchestrator itself must follow in `APPEND_SYSTEM.md`.

Children do not inherit the mode. Each child gets the tools and the prompt of its own [agent definition](agent-definitions.md).

## Prepare agents for an orchestrator

The parent can only do what your agents can do. Define at least one agent that explores, one that changes code, and one that checks the result.

Two habits need a change, because the parent has no file or shell tools:

- Let agents put their findings in the final message. The parent cannot open a report file.
- Have a child apply the changes from a [child worktree](worktrees.md), or apply them yourself. The parent cannot run the handoff command. The child that applies them must work in your checkout, not in its own worktree.
