# Example agents

Five agent definitions that you can copy and use. Each one combines different features.

| Example | What it shows |
| --- | --- |
| [scout](#scout) | A background child that can only read |
| [worker](#worker) | Edits in a separate Git worktree, with time and context limits |
| [reviewer](#reviewer) | A child that the parent waits for |
| [pair](#pair) | An interactive child that you work with in the Herdr app |
| [feature-lead](#feature-lead) | A child that launches other agents, with limits on depth and width |

## Install an example

1. Get the files. Clone this repository, or download single files from [`agents/`](agents/).
2. From the root of the clone, copy the examples that you want:

	```sh
	mkdir -p ~/.pi/agent/agents
	cp -i docs/examples/agents/scout.md ~/.pi/agent/agents/
	```

	With `-i`, `cp` asks before it replaces an agent definition of the same name.
3. Start Pi in a project. If Pi is already open and you had no agents before, run `/reload`.
4. Type the prompt from the section of the example.

To share an agent with one project, copy it to `.pi/agents/` in that project and [trust the project](../agent-definitions.md#trust-a-project-to-use-its-agents). To use `feature-lead` from `.pi/agents/`, also add `flags: --approve` to it. Without the flag, it cannot find `scout`, `worker`, and `reviewer` there.

No example sets `model`, so each child runs on the parent's model. To change that, add a [`model` field](../reference/frontmatter.md#model).

## scout

[`agents/scout.md`](agents/scout.md) finds code and reports where it is. You can type in the parent while it searches.

| Field | Effect |
| --- | --- |
| `mode: background` | Runs without a terminal, so it also works outside the Herdr app |
| `tools: read, grep, find, ls` | Leaves out the tools that edit files or run commands |

Try it:

```text
Use the scout agent to find where this project reads its configuration.
```

The report arrives in the parent as a message. If you use MCP servers, see [how to keep them out of a child](../child-capabilities.md#control-mcp-servers).

Guide: [Choose the tools](../child-capabilities.md#choose-the-tools).

For a longer definition of the same role, see [edxeth's scout agent](https://gist.github.com/edxeth/11b6a6cdf7c6068771a5e3f96ab5e34b). It names specific models, so change `model` and `allowed-models` to models that you have.

## worker

[`agents/worker.md`](agents/worker.md) makes one change and hands back a branch. Your own files stay as they are until you or the parent applies the change.

| Field | Effect |
| --- | --- |
| `worktree: true` | Gives each child a separate copy of the repository |
| `timeout: 1800` | Stops the child after 30 minutes |
| `timeout-warn-threshold: 80%` | Interrupts the child after 24 minutes, so that it can still write its report |
| `context-warn-threshold: 70%` | Tells the child to wrap up when its context window is 70% full |

Try it in a Git repository with at least one commit. Put in a function and a file of your own:

```text
Use the worker agent to add tests for parsePort in src/config.js. Then apply its changes to my checkout.
```

The result ends with a worktree handoff, which names the branch and the command that applies the changes. If your tests need ignored files such as `node_modules/`, list them in [`.worktreeinclude`](../worktrees.md#copy-ignored-files-with-worktreeinclude) first.

The body also tells the worker when to [ask its parent a question](../messaging.md#let-a-child-ask-its-parent).

Guides: [Child worktrees](../worktrees.md) and [Limits](../limits.md).

## reviewer

[`agents/reviewer.md`](agents/reviewer.md) checks a finished change. The parent continues only when it has the verdict.

| Field | Effect |
| --- | --- |
| `async: false` | Makes the parent wait for the report |
| `deny-tools: edit, write` | Removes two tools and keeps the others, such as `bash` for the tests |
| `thinking: high` | Sets the thinking level of the child |
| `timeout: 1200` | Ends the wait after 20 minutes at the latest |
| `timeout-warn-threshold: 80%` | Interrupts the child after 16 minutes, so that it can still write its report |

Try it in a repository with uncommitted changes:

```text
Use the reviewer agent to review my uncommitted changes. Then tell me what I must fix.
```

The parent answers after the review ends. A child with `bash` can still change files. The body forbids it, but no field blocks it.

Guide: [Choose whether the parent waits](../launching.md#choose-whether-the-parent-waits).

## pair

[`agents/pair.md`](agents/pair.md) opens a terminal in which you work with the child. The child already knows the conversation, and you type to it directly. It needs Pi in a [Herdr app](../herdr.md) pane.

| Field | Effect |
| --- | --- |
| `mode: interactive` | Opens the child in a terminal of its own. This is the default. |
| `session-mode: fork` | Starts the child with a copy of the parent's conversation |

The definition has no `auto-exit`, so the terminal stays open until you quit Pi in it.

First discuss a change with the parent. Then type:

```text
Open the pair agent so that I can work on this change with it.
```

The child proposes a plan and waits for you. When you are done, say so, read its report, and quit Pi in that terminal. The parent then gets the report. Both sessions edit the same files, so do not let the parent change them at the same time.

Guides: [Choose what the child knows](../launching.md#choose-what-the-child-knows) and [When a child ends](../launching.md#when-a-child-ends).

## feature-lead

[`agents/feature-lead.md`](agents/feature-lead.md) splits a feature, delegates the parts, and applies the results to your checkout. It does not commit. Install `scout`, `worker`, and `reviewer` too, because it launches them.

| Field | Effect |
| --- | --- |
| `spawning: scout, worker, reviewer` | Lets the child launch these three agents and no others |
| `spawn-depth: 1` | Stops the agents that it launches from launching more. This is the default. |
| `spawn-width: 3` | Lets at most three of its children run at once |
| `tools: read, bash` | Leaves out the edit tools. The tools to launch and message children stay. |

Try it in a Git repository with at least one commit. Describe a feature of your own with two separate parts:

```text
Use the feature-lead agent to add a --json flag to the list command and a --quiet flag to the build command, both with tests.
```

You get one report from `feature-lead` at the end. The changes are uncommitted files in your checkout. To look at its children while they run, ask the parent to [check on them](../observing.md#check-children-from-the-parent).

Guide: [Let a child launch agents](../child-capabilities.md#let-a-child-launch-agents).

## Write your own

Copy the example that is closest to your case, then change `name`, `description`, and the body. [Write an agent definition](../agent-definitions.md) explains each part, and the [frontmatter reference](../reference/frontmatter.md) lists every field. For an agent that makes several attempts and keeps the best one, see [LLM-as-a-verifier](../llm-as-a-verifier.md).
