# Choose what a child can use

Limit a child to the tools it needs, with the [agent definition fields](reference/frontmatter.md) on this page. For a child that only searches files, start with this list:

```yaml
tools: read, grep, find, ls
```

The child can read and search files. It cannot edit them, run commands, or launch other agents, and the parent cannot grant extra tools at launch.

Commands and extensions still run with your permissions. To restrict access to your machine, run Pi in a container.

## Choose the tools

Without a `tools` line, a child gets the tools of its extensions and Pi's default tools, normally `read`, `bash`, `edit`, and `write`.

| You want | Write |
| --- | --- |
| Only the tools you name | `tools: read, grep, web_search` |
| The default tools plus `grep`, without `write` | `tools: +grep, -write` |
| Exclude the tools you name | `deny-tools: bash, web_*` |
| Extension tools without Pi's built-in tools | `tools: none` |

- In a list without `+` or `-`, include each extension tool that the child needs. The tools for talking to its parent need no entry.
- Do not mix names with and without `+` or `-`, or the launch fails.
- Use `*` only in lists without `+` or `-`, or in `deny-tools`.
- Check the spelling, because Pi ignores unknown names.

## Control MCP servers

MCP servers give a child tools from outside Pi, such as a browser. By default, a child starts all enabled servers in your `mcp.json`, even if its `tools` list names none of their tools. To turn them off, write:

```yaml
flags: --no-mcp
```

An extension that replaces Pi's MCP support, such as `pi-mcp-adapter`, can still start its own.

To give a child only one server, such as `chrome-devtools`, name that server's tools and `codemode`, the tool that calls most of them. With `codemode` alone, the child can use every server. Write `_` for each character of the server name that is not a letter or a digit:

```yaml
tools: read, codemode, mcp__chrome_devtools__*
```

## Choose the extensions

By default, a child loads your extensions. To load fewer, list only the ones it needs, including any that provides its model:

```yaml
extensions: npm:@acme/pi-web-search
```

An entry is a path, an `npm:` or `git:` source, or a built-in extension such as `builtin:mcp`. You do not list pi-subagents. To load no other extensions, write `extensions: none`.

If you also write a `tools` list, name the extension's tools there, or the child cannot use them.

If you limit the extensions, the child also loses its MCP servers. To keep the tools of one server, name them in `tools`, as in `tools: read, codemode, mcp__github__*`.

By default, a child skips the extensions in a project's `.pi/extensions/`, even when you trust the project. An agent in that project can load one by its path, as in `extensions: .pi/extensions/deploy.ts`. To load all of them, leave `extensions` out and follow [Trust a project to use its agents](agent-definitions.md#trust-a-project-to-use-its-agents) for the child.

## Choose the skills

By default, a child sees your personal skills but not the project's. To allow just `tdd` and all skills in the project's `.pi/skills/` and `.agents/skills/`, write:

```yaml
skills: tdd, @project
```

For no personal or project skills, write `skills: none`. The launch fails when Pi cannot find a skill that you name. A child with neither `read` nor `bash` sees no skills, because it cannot open them.

The parent can also tell a child to use a skill that is not in the child's list. The agent list tells the parent to give the path of the skill's `SKILL.md`, so that a child with `read` or `bash` can open it without searching for it.

To put a skill's full text before the task, instead of waiting for the child to read it, write:

```yaml
inject-skills: tdd
```

If you also write a `skills` list, it must include that skill.

## Let a child launch agents

By default, a child cannot launch agents. Name the ones it can launch, as the example agent [`feature-lead`](examples/agents/feature-lead.md) does:

```yaml
spawning: scout, worker
```

To allow any agent, write `spawning: true`. You do not add anything to `tools`.

Before a child can launch agents from a project's `.pi/agents/`, follow [Trust a project to use its agents](agent-definitions.md#trust-a-project-to-use-its-agents) for the child.

By default, `scout` and `worker` cannot launch agents themselves here. To let `worker` do so, add `spawn-depth: 2` to this definition and a `spawning` line to the definition of `worker`.

## Limit how many children run at once

By default, a session can run 16 children at once. An interactive child counts until its terminal closes. If a launch fails because of the limit, launch fewer children or wait for one to finish.

To limit an agent, and each agent below it, to four children at once, write `spawn-width: 4` in its definition.

To raise the limit for your own session, start Pi with a higher number. Raise it in small steps, because each child can load its own extensions and MCP servers:

```sh
PI_SUBAGENT_MAX_SPAWN_WIDTH=32 pi
```
