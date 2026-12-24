# Write an agent definition

An agent definition is a Markdown file that names an agent and says what it does and how it runs.

## The parts of a definition

The [quick start](../README.md#quick-start) creates an agent. This longer version of it shows the parts of a definition:

```markdown
---
name: scout
description: Finds the files, symbols, and call paths behind a question about this repository. Use before a change in unfamiliar code. Not for edits or web research.
mode: background
tools: read,grep,find,ls
---

You are a codebase scout. Find the code that answers the task.

- Read enough of each file to be sure what it does.
- Do not propose changes.
- Report each relevant file with its path, the line numbers, and one sentence on its role.
- Say what you looked for and did not find.
```

The block between the `---` lines is the frontmatter. A first agent needs four fields:

| Field | What to write |
| --- | --- |
| `name` | The name the parent uses to launch the agent. Without it, the file name without `.md` is the name. |
| `description` | What the agent does and when to use it. The parent reads it to pick an agent. |
| `mode` | `background` runs the child without a terminal. The default is an interactive child, which needs the [Herdr app](herdr.md). |
| `tools` | The built-in tools the child may use. |

The child runs on the parent's model unless you set `model` or the parent picks another model for a launch. The [frontmatter reference](reference/frontmatter.md) lists every field, and [Launch and resume children](launching.md) explains when to choose an interactive child.

A format mistake often gives no error. pi-subagents then skips the file or ignores the field. See [Format](reference/frontmatter.md#format).

## Choose where the file lives

| Folder | Who gets the agent |
| --- | --- |
| `~/.pi/agent/agents/` | You, in every project |
| `.pi/agents/` in a project | Everyone who works in that project and trusts it |

The global folder is `agents/` in Pi's [agent dir](reference/settings.md#agent-dir), which is `~/.pi/agent` by default.

pi-subagents reads `.md` files directly in these folders, not in subfolders. It looks for `.pi/agents/` only in the folder where you start Pi, not in the folders above it.

A project agent replaces a global agent of the same name. The two files are not merged, so repeat every field you want to keep.

To switch an agent off without deleting its file, set `enabled: false` or toggle it in [`/subagents`](observing.md). Switching off a project agent brings back the global agent of the same name.

## Trust a project to use its agents

A repository that you cloned can contain agents with any instructions, so project agents stay off until you approve the project. Global agents work without an approval. Approve a project in one of two ways:

- Run `/trust` in Pi, choose `Trust` or `Trust parent folder`, and restart Pi. Pi saves the decision.
- Start Pi with `pi --approve` to approve the project for that process only.

Pi does not ask about trust when `.pi/agents/` is the only project configuration. Run `/trust` yourself in that case.

The choice `Trust (this session only)` does not enable project agents. Neither does `"defaultProjectTrust": "always"` in Pi's settings.

Your approval does not extend to children. A child that launches agents finds the ones in `.pi/agents/` only when its own definition approves the project. Set `flags: --approve` for a background child, or `trust-project: true` for an interactive child. Either setting also [loads the project's extensions](child-capabilities.md#project-extensions-need-project-trust).

## Write a description the parent can act on

The roster is the list of agents in the parent's system prompt. It shows the name, the description, and the limits of each agent, and how the agent runs. It does not show the body.

The parent picks an agent from the roster, so put three things in the description:

- What the agent does and what it returns.
- When to use it.
- What it is not for, when another agent covers that work.

| Description | What the parent can conclude |
| --- | --- |
| `Helps with code.` | Nothing that separates this agent from the others |
| `Reviews a finished diff for bugs and missing tests. Use after a change is complete. Not for style.` | When to launch it, and what to keep for another agent |

Give every agent a description. An agent without one is missing from the roster, and the parent is told not to launch an agent that is missing there.

## Write the body for the child

The body holds the standing instructions for the child: its role, its rules, and the report you expect. The parent writes the task for each launch, so keep one-time details out of the body.

- State the limits, such as "Do not edit files".
- Describe the report. The child's final message is what the parent receives.
- Leave out rules that your `AGENTS.md` already states. A child loads the same context files as any Pi session in that folder.
- Do not explain that it is a child. pi-subagents tells every child that a parent wrote its task and that its final message is its result.

By default, the body comes before the task in the child's first message. To make it part of the child's system prompt, set `system-prompt: append`. To replace Pi's system prompt with it, set `system-prompt: replace`.

## Fix an agent that the parent does not use

The roster is built again each time you send a message, so an edited definition applies from your next message. If Pi started without any definition, run `/reload` after you add the first one.

If an agent is missing from the roster, check these causes:

- It has no `description`, or it has `enabled: false`.
- It is a project agent and the project is not approved.
- It is interactive and Pi does not run in a Herdr app pane. Pi shows a notice that names the agent.
- Its `visible-to` field excludes this session. See [what a child may launch](child-capabilities.md).

One invalid value can stop every launch. See [Bad values](reference/frontmatter.md#bad-values).

## Tell a session when to delegate

The parent is told to launch a listed agent for specialist, complex, or parallel work. It is also told to do small tasks itself. You can direct it further:

- For one task, name the agent in your message.
- For every session, write your rules in a context file such as `AGENTS.md`.
- For a parent that delegates all work, use [orchestrator mode](orchestrator-mode.md).

Children load the same context files. Without a marker, a child also reads the rules you wrote for the parent. Wrap those rules in root-only markers, each alone on its line:

```markdown
<!-- pi-subagents:root-only -->
## Delegation

Launch scout before you change code you have not read.
Launch reviewer after every change to src/billing/.
<!-- /pi-subagents:root-only -->
```

The session you type in keeps the text. Every child drops the block before its model reads the file. If one of the two markers is missing, the text stays in the child.

A child with `session-mode: fork` can still see the block, because it starts from a copy of the parent's conversation.
