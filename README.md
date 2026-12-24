# pi-subagents

pi-subagents is an extension for the [Pi coding agent](https://github.com/earendil-works/pi). It lets your Pi session, the parent, hand tasks to named agents that you define in Markdown files. Each agent runs as a child, also called a subagent. A child is a separate Pi session with its own context and tools. Its report comes back to the parent.

Use it to run work in parallel, to get an independent review, or to keep a long search out of your main conversation. You do not need it for a small task that one session can finish, because each child makes its own model calls.

https://github.com/user-attachments/assets/e0b97493-6c9b-4710-ba26-a6c08230ba28

## Install

```bash
pi install git:github.com/edxeth/pi-subagents
```

You need Pi 1.5.1 or later. The tests run against Pi 1.8.0.

## Quick start

pi-subagents does nothing until you have an agent definition, so write one first.

Create the folder `~/.pi/agent/agents/` if it does not exist. Save this file in it as `scout.md`:

```markdown
---
name: scout
description: Finds the files and call paths behind a question about this repository. Not for edits.
mode: background
tools: read,grep,find,ls
---

You are a codebase scout. Find the code that answers the task.
Report each relevant file with its path, the line numbers, and one sentence on its role.
```

Then try it:

1. Start `pi` in a repository. If Pi is already open, run `/reload`.
2. Name the agent in your prompt: `Use the scout agent to find where we parse the config file.`

The parent launches the child, and the Agents panel above the editor shows that it runs. You can keep typing. When the child finishes, its report appears in the conversation, and then the parent answers you.

The same prompt works without the Pi interface. This command waits for the child, then prints the parent's answer:

```bash
pi -p "Use the scout agent to find where we parse the config file."
```

Two things need more setup:

- Interactive children, which you can watch and type to, need the [Herdr app](docs/herdr.md). An agent without `mode: background` is interactive.
- Agents in a project's `.pi/agents/` folder stay off until you [trust the project](docs/agent-definitions.md#trust-a-project-to-use-its-agents).

Next, [write your own agent definition](docs/agent-definitions.md).

## Documentation

If you are an agent, start with the file for your job:

- To write an agent definition, read [docs/agent-definitions.md](docs/agent-definitions.md). Then look up each field in [docs/reference/frontmatter.md](docs/reference/frontmatter.md), because some wrong values give no error.
- To launch subagents, read [docs/launching.md](docs/launching.md). The parameters of each tool are in [docs/reference/tools.md](docs/reference/tools.md).

### Guides

| Goal | Where to read |
| --- | --- |
| Write an agent, choose its folder, and describe it so that the parent picks it | [Agent definitions](docs/agent-definitions.md) |
| Choose the tools, extensions, MCP servers, and skills of a child | [Child capabilities](docs/child-capabilities.md) |
| Let a child launch agents of its own | [Let a child launch agents](docs/child-capabilities.md#let-a-child-launch-agents) |
| Launch an agent and choose what it knows | [Launching](docs/launching.md) |
| Run several agents at once | [Launch several children in one call](docs/launching.md#launch-several-children-in-one-call) |
| Give a finished child more work | [Resume a child](docs/launching.md#resume-a-child) |
| Use agents from a script | [Launch from `pi -p`](docs/launching.md#launch-from-pi--p) |
| Watch and type to a child in a terminal pane | [Herdr](docs/herdr.md) |
| See what a child does, or stop it | [Observing children](docs/observing.md) |
| Redirect a running child, or let it ask its parent a question | [Messages](docs/messaging.md) |
| Limit how long a child runs and how full its context gets | [Limits](docs/limits.md) |
| Let a child edit code without touching your checkout | [Child worktrees](docs/worktrees.md) |
| Keep working while a test suite or a server runs | [Background jobs](docs/background-jobs.md) |
| Split one large task among several children | [Swarm mode](docs/swarm-mode.md) |
| Make the parent delegate everything | [Orchestrator mode](docs/orchestrator-mode.md) |
| Run several attempts at a task and keep the best one | [LLM-as-a-verifier](docs/llm-as-a-verifier.md) |

### Reference

- [Frontmatter](docs/reference/frontmatter.md): every field of an agent definition, with its values and default.
- [Tools and slash commands](docs/reference/tools.md): every tool parameter and every command.
- [Environment variables](docs/reference/environment-variables.md): every variable that you can set.
- [Settings](docs/reference/settings.md): `pi-subagents.json`, keybindings, and file locations.

### Examples and development

- [Examples](docs/examples/): agent definitions and recipes to copy.
- [Contributing](docs/contributing.md): test commands, static checks, Git hooks, and live scripts.
- [Glossary](GLOSSARY.md): the terms that the code and the design records use.

## Community

Join the [Discord community](https://discord.gg/whhrDtCrSS) to meet other people who build with AI. Members talk about new models, tools, workflows, and ideas, and about which of them are worth your attention.

Members also get access to heavily discounted AI products and services. The deals include ChatGPT Plus and other tools for a few dollars.

## Acknowledgements

Special thanks to [@FasalZein](https://github.com/FasalZein) and [@isthatyousaf](https://github.com/isthatyousaf) for their contributions and ideas. They also provided access to frontier models such as GPT and Claude, which made it possible to experiment and build this extension. I owe them a lot.

## Credits

pi-subagents began as a fork of [HazAT/pi-interactive-subagents](https://github.com/HazAT/pi-interactive-subagents).

## License

[MIT](LICENSE)
