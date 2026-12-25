# Write an agent

Write an agent for a job you often repeat, such as searching code or reviewing a change. Your session, the parent, can then start a child to do it whenever a task fits.

## Start with four fields

An agent is one Markdown file. The [pi-subagents](../README.md) quick start creates an agent called `scout`, and its file begins like this:

```markdown
---
name: scout
description: Finds where the code does something without changing files.
mode: background
tools: read,grep,find,ls
---
```

The fields between the `---` lines are called frontmatter:

| Field | What to write |
| --- | --- |
| `name` | The name you use in prompts. |
| `description` | What the agent does and when the parent should choose it. |
| `mode` | `background` runs the child out of sight. Without this line, the child opens in its own terminal, where you can type to it. That needs the setup in [Watch children in the Herdr app](herdr.md). |
| `tools` | The tools the child may use. The four in `scout` read and search files. |

Below the second `---`, write the agent's body, the instructions that the child follows. For a complete file, copy [`scout`](examples/agents/scout.md) or another of the [Example agents](examples/README.md).

Check each field you add against [Agent definition fields](reference/frontmatter.md), because some mistakes give no error.

## Choose where the file lives

Save the file in `~/.pi/agent/agents/` to use the agent in all projects, or in a project's `.pi/agents/` to use it only there. Subfolders are ignored. To use project agents, start Pi in the folder that contains `.pi/`.

A project agent replaces your own agent of the same name completely, so repeat every field you want to keep.

After you add your first agent, run `/reload`. Later edits apply from your next message.

## Trust a project to use its agents

Project agents stay off until you trust the project. Read its `.pi/` folder first, because trust also lets the project's extensions run with your permissions.

- To save your decision, run `/trust`, choose **Trust**, and restart Pi.
- To trust the project for one run, start Pi with `pi --approve`.

If the project has agents but no other Pi configuration, Pi does not ask about trust, so run `/trust` yourself. Neither **Trust (this session only)** nor `defaultProjectTrust` set to `always` turns project agents on.

Trust does not extend to children. A child that launches project agents must trust the project too, and the project's extensions can then run in that child. To allow this, add `flags: --approve` to the definition of the agent that launches the others.

## Write a description the parent can act on

The parent sees the description, not the body. Without a description, it does not see the agent at all. Name a specific job on one line, such as `Reviews a finished change for bugs and missing tests without commenting on style.`

## Write the body for the child

Write what holds for every task. The parent adds the task at each launch. For example:

```text
Do not edit files. In your final message, give the path and line of each bug and explain how to reproduce it.
```

The parent gets the final message as the report.

## Fix an agent that the parent does not use

To see what the parent can use, ask it: `Which agents can you launch? Use no tools.`

If an agent is missing from the answer, check these causes:

- It has no `description`, or it is switched off. To switch it on or off, select it on the **Agents** tab of `/subagents` and press **Space**.
- It is a project agent and you have not trusted the project.
- It is interactive, and Pi does not run in a terminal of the Herdr app. Pi shows a warning that names the agent. Follow [Watch children in the Herdr app](herdr.md) or set `mode: background`.
- Its `visible-to` field leaves out your session.
- An agent file has a wrong value, such as `timeout: soon`. One such file can stop all agents. Pi shows a warning that names the file.

## Tell a session when to delegate

Name an agent in a prompt to choose who does that task. For rules that hold in every session, use `AGENTS.md`. To delegate all work, use [Make the parent delegate everything](orchestrator-mode.md).

Children read the same `AGENTS.md`. Put rules that only the parent should follow between these two markers, each on its own line:

```markdown
<!-- pi-subagents:root-only -->
Launch scout before you change code that you have not read.
<!-- /pi-subagents:root-only -->
```

If either marker is missing, children read the rules too. A child with `session-mode: fork` also sees them in the copied conversation.
