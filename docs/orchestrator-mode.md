# Make the parent delegate everything

Use orchestrator mode when children should do all the work, for example on several research questions or in repeated rounds of changes and reviews. The parent manages the children and combines their reports, so files and command output do not fill its conversation.

Even reading one file takes a child, so stay in a normal session for a small change. If the parent should work alongside its children, use [Split a large task with `/swarm`](swarm-mode.md) instead.

## Prepare your agents

You need at least one agent. After you [write an agent](agent-definitions.md), run `/reload`. For work on code, define agents that explore, change code, and check the result.

- Tell your agents to put their findings in the report, because the parent cannot open files.
- The parent cannot apply the changes of a child that has [its own copy of the code](worktrees.md). Apply them yourself, or let an agent with `worktree: false` do it.

## What changes for the parent

The parent keeps only the tools that manage children. All its other tools, such as `read` and `bash`, are gone until you turn the mode off.

The parent does not see your `AGENTS.md`, your `SYSTEM.md`, or the list of your skills. Put rules for it in `~/.pi/agent/APPEND_SYSTEM.md`. Normal sessions read that file too.

Children keep the tools and instructions of their own agents.

## Turn it on or off

If a swarm is on, type `/swarm stop` first, because the switch takes away the tools that the swarm needs. Then wait until the parent and its children finish, or stop them.

1. Type `/subagents` or press **Alt+S**.
2. Press **Right Arrow** until you reach the **Orchestrator** tab.
3. Select **Enable in this session** to keep your conversation, or **Start a fresh orchestrator session** for an empty one. Press **Enter**. To confirm a fresh session, press **y** and then **Enter**.

The tab then shows `Orchestrator: On`. To go back, select **Disable in this session** or **Start a fresh normal session** in the same tab. After a fresh start, `/resume` brings back the old conversation.

A conversation that you reopen keeps its mode.

## Make it the default

In the **Orchestrator** tab, select **Default for new sessions** and press **Enter**. To use the mode only for new conversations in one run of Pi, set a variable instead:

```bash
PI_ORCHESTRATOR_MODE=1 pi
```
