# Settings and files

Change keyboard shortcuts, how the panels start, and whether new conversations start in orchestrator mode. The settings apply to all your projects and need at least one agent. After you [write an agent](../agent-definitions.md), run `/reload`.

## `pi-subagents.json`

The settings are in `~/.pi/agent/pi-subagents.json`. To move Pi's folder `~/.pi/agent`, set [`PI_CODING_AGENT_DIR`](environment-variables.md).

This example shows every setting with its default:

```json
{
	"orchestratorDefault": false,
	"panels": {
		"agents": "collapsed",
		"jobs": "collapsed"
	},
	"keybindings": {
		"agents.list.toggle": "alt+s",
		"agents.panel.toggle": "alt+shift+s",
		"jobs.list.toggle": "ctrl+alt+b",
		"jobs.panel.toggle": "alt+shift+j"
	}
}
```

| Setting | Values | What it does |
| --- | --- | --- |
| `orchestratorDefault` | `true` or `false` | `true` starts new conversations in orchestrator mode, where the parent delegates all work. You can also change it in `/subagents`. |
| `panels.agents` | `"collapsed"` or `"expanded"` | How the Agents panel starts |
| `panels.jobs` | `"collapsed"` or `"expanded"` | How the Jobs panel starts |
| `keybindings` | See [Keybindings](#keybindings) | The shortcuts for lists and panels |

When you collapse or expand a panel, its new state is saved in this file.

Run `/reload` after you edit the file. To restore a default, delete the entry.

Mistakes in the file give no message when Pi starts. If a setting has no effect, check the spelling and the JSON syntax.

## Keybindings

| Name | Default shortcut | What it does |
| --- | --- | --- |
| `agents.list.toggle` | `alt+s` | Opens or closes `/subagents` |
| `agents.panel.toggle` | `alt+shift+s` | Collapses or expands the Agents panel |
| `jobs.list.toggle` | `ctrl+alt+b` | Opens or closes `/jobs` |
| `jobs.panel.toggle` | `alt+shift+j` | Collapses or expands the Jobs panel |

Give a name one shortcut, a list of shortcuts, or an empty list for none:

```json
{
	"keybindings": {
		"agents.list.toggle": ["alt+s", "f6"],
		"agents.panel.toggle": "f7",
		"jobs.list.toggle": []
	}
}
```

Pi's [Keybindings Reference](https://pi.dev/docs/latest/keybindings) shows how to write each shortcut. You cannot use a shortcut that Pi reserves, such as `ctrl+c`. A shortcut that you give to two names works for neither.

If a shortcut does nothing, your terminal may use it or may not support it. Choose another, or follow Pi's guide [Configure your terminal](https://pi.dev/docs/latest/terminal-setup).

## Files

pi-subagents keeps its working files in `~/.pi/agent/cache/pi-subagents`. Set [`PI_SUBAGENT_CACHE_DIR`](environment-variables.md) to move this folder. Do not share it. It holds your prompts, and the records of agents that [run several attempts](../llm-as-a-verifier.md) can contain API keys.

A child's session file is beside the one of its parent, usually in `~/.pi/agent/sessions`. To resume the child later, keep that file and the files beside it that start with the same name.

### Free disk space

In the folder of working files, you can delete `projects` and `llm-verifier` when no Pi session, child, background job, or run with several attempts is active. First copy the swarm boards and reports that you want to keep. You cannot continue an unfinished run with several attempts afterward.

Do not delete `worktrees` by hand, because it can hold work that is on no branch. [Give a child its own copy of the code](../worktrees.md) explains how to remove a worktree safely.
