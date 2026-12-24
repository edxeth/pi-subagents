# Choose what a child can use

An [agent definition](agent-definitions.md) sets the tools, extensions, MCP servers, and skills of a child, and the agents that the child may launch. The parent cannot change these choices when it launches the child. [The frontmatter reference](reference/frontmatter.md) lists every field.

Most agent definitions need only a `tools` line:

```yaml
tools: read, grep, find, ls
```

This child can read and search files. It cannot edit files or run shell commands, and it cannot launch other agents. [`scout`](examples/agents/scout.md) is a whole definition with this line.

The fields on this page limit what the model is offered. They are not a sandbox. Loaded extensions run with your permissions, and a child with `bash` can do anything your account can do. Run Pi in a container when you need a security boundary.

## Choose the tools

Without a `tools` line, a child gets the default tools of Pi and the tools of every extension that it loads. The defaults are `read`, `bash`, `edit`, and `write`, unless your Pi setting `defaultTools` changes them.

| You want | Write |
| --- | --- |
| The default tools | No `tools` line, or `tools: all` |
| Only the tools you name | `tools: read, grep, web_search` |
| The defaults with small changes | `tools: +grep, -write` |
| Extension tools without the built-in tools | `tools: none` |
| Everything except some tools | `deny-tools: bash, mcp__*` |

Follow these rules when you write a list:

- An allowlist also removes extension tools that it does not name. Name every tool that the child needs, including tools that an extension calls from inside its own tools.
- An allowlist accepts `*` patterns, such as `web_*`. Entries with `+` or `-` take exact names only.
- Do not mix plain names with `+` or `-` entries. The launch fails.
- `deny-tools` wins over `tools`. It accepts `*` patterns too.
- Check the spelling. Pi ignores a tool name that it does not know. The launch result warns you when a name looks like a misspelled built-in tool, but not when you misspell an extension tool.

You do not list the tools that a child uses to talk to its parent. An allowlist keeps them. To take messaging away, see [message a running child](messaging.md).

To give a child `exec_command`, see [background jobs](background-jobs.md#opt-an-agent-in).

## Choose the extensions

A child loads the extensions that Pi finds for it. Write `extensions` to load fewer:

```yaml
extensions: npm:@acme/pi-web-search, ./extensions/citations.ts
```

`extensions: none` loads no extensions. A list loads only the entries in it. An entry is a path, an `npm:` or `git:` source, or a built-in extension of Pi such as `builtin:mcp`. You never list pi-subagents itself.

For the folder that a relative path starts at, see [relative paths](reference/frontmatter.md#relative-paths).

An extension and its tools are separate choices. With `extensions: npm:@acme/pi-web-search` and `tools: read`, the extension loads but the model cannot call its tools. Omit `tools` when the extension list already limits the child enough.

### Project extensions need project trust

Children do not [trust the project](agent-definitions.md#trust-a-project-to-use-its-agents) by default, even when the parent does. A child therefore skips the extensions in `.pi/extensions/`. You have two ways to load them:

- Name the extension file in `extensions`. This works without project trust.
- Trust the project. Set `trust-project: true` for an interactive child, or `flags: --approve` for a background child. The child then also loads project settings, project MCP servers, and project skills.

### Built-in extensions of Pi

`extensions: none` and an extension list also turn off `codemode`, `tool_search`, and MCP support. Name the tool in `tools` to get its extension back:

```yaml
extensions: none
tools: read, codemode, mcp__github__*
```

This child loads codemode and MCP support, and no other extension. The exact names `codemode` and `tool_search` load their extension. A pattern such as `code*` does not. Any entry that starts with `mcp__` loads MCP support.

If you launch children through a [wrapper command](launching.md), pi-subagents does not add these extensions. List `builtin:codemode`, `builtin:tool-search`, or `builtin:mcp` in `extensions` yourself.

## Control MCP servers

A child with MCP support connects to every enabled server in `mcp.json`. A short `tools` list does not prevent this. The child at the top of this page starts every server, although it has no use for them.

Turn MCP off for an agent that does not need it:

```yaml
flags: --no-mcp
```

`extensions: none` also stops the servers, unless `tools` or `extensions` brings MCP support back. `--no-mcp` does not affect an extension that replaces the MCP support of Pi, such as `pi-mcp-adapter`.

To give a child the tools of one server, name them with the server name. Name `codemode` or `tool_search` too, because the model reaches most MCP tools through one of them:

```yaml
tools: read, codemode, mcp__chrome_devtools__*
```

Write `_` for each character of the server name that is not a letter or a digit. The server `chrome-devtools` becomes `mcp__chrome_devtools__*`. An `mcp__` entry in an allowlist removes the MCP tools that no entry matches. The child still connects to the other servers.

## Choose the skills

A child sees the skills that Pi finds for it. Because children do not trust the project by default, these are your global skills without the project's skills.

| You want | Write |
| --- | --- |
| Every skill that Pi finds for the child | No `skills` line, or `skills: all` |
| No skills | `skills: none` |
| Some skills | `skills: tdd, release-notes` |
| The skills of the project | `skills: @project` |
| Some skills and the skills of the project | `skills: tdd, @project` |

`@project` adds the skills in `.pi/skills/` and `.agents/skills/` of the project. It reads the folders at each launch and resume, so a new skill needs no change to the agent definition. It works without project trust. You cannot combine it with `all` or `none`.

A name that Pi cannot find makes the launch fail. This has two common causes:

- The skill belongs to the project, and the child does not trust the project. Add `@project`.
- The skill belongs to a package that is not installed. Install the package first. If `extensions` is `none` or a list, a package listed there adds its skills too.

Keep `read` or `bash` in a `tools` allowlist. Without one of them, Pi does not show the skill list to the model.

### Show or hide a skill

Add `=auto` or `=manual` to a named skill to change whether the model of this child sees it:

```yaml
skills: release-notes=auto, tdd=manual
```

`=auto` shows the skill even when its `SKILL.md` sets `disable-model-invocation: true`. `=manual` hides it from the model, and a person can still run it with `/skill:tdd` in an interactive child.

### Put a skill in the task

A child decides itself when to read a skill that it sees. Use `inject-skills` when the child must follow a skill from the start:

```yaml
skills: tdd, release-notes
inject-skills: tdd
```

The child gets the full text of `tdd` before its task. The skill must be available under `skills`, or the launch fails. `inject-skills` does not accept `@project`, so name each skill.

## Let a child launch agents

A child cannot launch agents unless its definition sets `spawning`. Name the agents that it may launch:

```yaml
spawning: scout, worker
spawn-width: 4
```

`spawning: true` allows any agent. This child can launch, resume, stop, and observe its children. A `tools` allowlist does not remove the tools for that. [`feature-lead`](examples/agents/feature-lead.md) is a whole definition of an agent that launches others.

Three more conditions apply to each launch:

- The [`visible-to` field](reference/frontmatter.md) of the target agent must include the launching agent. The default includes everyone.
- An agent cannot launch itself.
- A child finds the agents in `.pi/agents/` only when it [trusts the project](#project-extensions-need-project-trust).

### Limit the depth

`spawn-depth` sets how many levels of children may run below a child. The default is 1. The child above can launch `worker`, but `worker` cannot launch anything, even if it sets `spawning`.

For a chain of two levels, set `spawn-depth: 2` on the first agent and `spawning` on both. Each level has one less than the level above it, so agents that launch each other always stop.

### Limit the width

Each session may run 16 children at the same time. `spawn-width` lowers this number for one agent. It cannot raise it.

A launch that exceeds the limit fails. Pi does not queue it, and a call with several children launches none of them. Launch fewer children, or wait until one reports. An interactive child with `auto-exit: false` counts until you close it.

### Set limits for every agent

Set these limits with environment variables when you start Pi. To raise the limit of 16 for the session that you start, set `PI_SUBAGENT_MAX_SPAWN_WIDTH`. To lower the depth for every agent, set `PI_SUBAGENT_SPAWN_DEPTH`. To lower the width for every session, set `PI_SUBAGENT_SPAWN_WIDTH`. See [environment variables](reference/environment-variables.md).

For example, this session may run 32 children at once:

```sh
PI_SUBAGENT_MAX_SPAWN_WIDTH=32 pi
```

Raise the width in small steps. Each child is a separate Pi process with its own extensions and MCP servers, and children that use the same provider share its rate limits.
