# pi-subagents

pi-subagents lets your [Pi](https://github.com/earendil-works/pi) session hand work to other Pi sessions while you keep typing. One can search the code while another reviews a change, and what they read stays out of your conversation.

Your session is the parent. Each session that it starts is a child, which sends back a report. Every child makes its own model requests, so do small jobs in your own session.

https://github.com/user-attachments/assets/e0b97493-6c9b-4710-ba26-a6c08230ba28

## Install

For an existing version 2 setup, follow [Migrate from version 2](docs/migrating-from-v2.md) before you install anything.

You need Pi 1.5.1 or later on Linux or macOS.

```bash
pi install git:github.com/edxeth/pi-subagents
```

## Quick start

pi-subagents needs at least one agent. Create the folder `~/.pi/agent/agents/` if necessary, and save this file there as `scout.md`:

```markdown
---
name: scout
description: Finds where the code does something without changing files.
mode: background
tools: read,grep,find,ls
---

Find the code that answers the question.
Report each file's path, the relevant lines, and what the code does.
```

1. Start `pi` in a repository. If Pi is already open, run `/reload`.
2. Name the agent in your prompt: `Use the scout agent to find where we parse the config file.`

Watch the Agents panel above the editor while you keep working. The report appears in your conversation, and then the parent replies.

Keep `mode: background` in your agents unless you use the Herdr app. Without that line, a child opens in its own terminal, which needs the app.

## Documentation

To create or change an agent, start with [Write an agent](docs/agent-definitions.md). Then check each field in [Agent definition fields](docs/reference/frontmatter.md), because some wrong values give no error.

### Guides

| Page | What it covers |
| --- | --- |
| [Write an agent](docs/agent-definitions.md) | Folders, descriptions, instructions, and project trust |
| [Example agents](docs/examples/README.md) | Agents to copy, each with a prompt to try |
| [Launch and resume children](docs/launching.md) | Run several at once, choose a model, make the parent wait for a reviewer, and use `pi -p` in scripts |
| [Talk to a running child](docs/messaging.md) | New instructions, and questions from a child to its parent |
| [See what your children are doing](docs/observing.md) | Progress, alerts, and how to stop a child |
| [Watch children in the Herdr app](docs/herdr.md) | Children in terminals that you can type in |
| [Choose what a child can use](docs/child-capabilities.md) | Tools, extensions, MCP servers, skills, other agents, and how many children run at once |
| [Limit a child's time and context](docs/limits.md) | Stop a child that runs too long, and still get a report |
| [Give a child its own copy of the code](docs/worktrees.md) | Edits on a separate Git branch |
| [Run commands in the background](docs/background-jobs.md) | Test suites and servers that run while you keep working |
| [Split a large task with `/swarm`](docs/swarm-mode.md) | One large task, divided among several children |
| [Make the parent delegate everything](docs/orchestrator-mode.md) | A parent that only coordinates its children |
| [Run several attempts and keep the best one](docs/llm-as-a-verifier.md) | A model picks the best result for a hard task, at a higher cost |

### Reference

| Page | What it covers |
| --- | --- |
| [Agent definition fields](docs/reference/frontmatter.md) | Every field, its values, and its default |
| [Slash commands and tools](docs/reference/tools.md) | The commands that you type, and the tool names for an agent definition |
| [Settings and files](docs/reference/settings.md) | Keyboard shortcuts, file locations, and `pi-subagents.json` |
| [Environment variables](docs/reference/environment-variables.md) | Defaults and limits for all agents, and where terminals open |
| [Verifier models](docs/reference/verifier-models.md) | Models that can compare attempts, and their servers and API keys |

To work on pi-subagents itself, read [Contributing](docs/contributing.md).

## Community

Join the [Discord community](https://discord.gg/whhrDtCrSS) to meet other people who build with AI. Members talk about new models, tools, workflows, and ideas, and about which of them are worth your attention.

Members also get access to heavily discounted AI products and services. The deals include ChatGPT Plus and other tools for a few dollars.

## Acknowledgements

Special thanks to [@FasalZein](https://github.com/FasalZein) and [@isthatyousaf](https://github.com/isthatyousaf) for their contributions and ideas. They also provided access to frontier models such as GPT and Claude, which made it possible to experiment and build this extension. I owe them a lot.

## Credits

pi-subagents began as a fork of [HazAT/pi-interactive-subagents](https://github.com/HazAT/pi-interactive-subagents).

## License

[MIT](LICENSE)
