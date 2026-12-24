# Settings

pi-subagents has one settings file, `pi-subagents.json`, and keeps its working files in a cache folder.

## Agent dir

The agent dir is Pi's configuration folder. It is `~/.pi/agent` unless [`PI_CODING_AGENT_DIR`](environment-variables.md#folders) names another folder.

## `pi-subagents.json`

The file is `<agent dir>/pi-subagents.json`. There is no project-level version of this file. The settings and keys work only when you have at least one [agent definition](../agent-definitions.md), because pi-subagents stays off without one.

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

| Key | Values | Default | Effect | Read |
| --- | --- | --- | --- | --- |
| `orchestratorDefault` | `true` or `false` | `false` | Starts new sessions in [orchestrator mode](../orchestrator-mode.md). `PI_ORCHESTRATOR_MODE` wins over it. `/subagents` can change it. | At session start |
| `panels.agents` | `"collapsed"` or `"expanded"` | `"collapsed"` | How the [Agents panel](../observing.md) starts. Toggling the panel saves the new state. | At session start |
| `panels.jobs` | `"collapsed"` or `"expanded"` | `"collapsed"` | How the [Jobs panel](../background-jobs.md) starts. Toggling the panel saves the new state. | At session start |
| `keybindings` | Object of action ids and keys | See [Keybindings](#keybindings) | Changes the keys that pi-subagents adds to Pi. | When Pi loads the extension |

Run `/reload` or restart Pi after you edit the file.

pi-subagents adds missing `panels` and `keybindings` entries with their defaults. A later change of a default does not reach you until you delete the entry.

pi-subagents uses the default for a value that it does not accept, and shows no notice. The same holds for a file that is not a valid JSON object. When a setting has no effect, check its spelling here.

## Keybindings

| Action id | Default key | What the key does |
| --- | --- | --- |
| `agents.list.toggle` | `alt+s` | Opens or closes `/subagents` |
| `agents.panel.toggle` | `alt+shift+s` | Collapses or expands the Agents panel |
| `jobs.list.toggle` | `ctrl+alt+b` | Opens or closes `/jobs` |
| `jobs.panel.toggle` | `alt+shift+j` | Collapses or expands the Jobs panel |

A value is one key, a list of keys, or an empty list that turns the action off:

```json
{
	"keybindings": {
		"agents.list.toggle": ["alt+s", "f6"],
		"agents.panel.toggle": "f7",
		"jobs.list.toggle": []
	}
}
```

Keys use the syntax of Pi's own `keybindings.json`, which Pi's `docs/keybindings.md` describes.

An action keeps its default key when you leave it out, or when its value is not a key or is reserved by Pi, such as `ctrl+c`. A key that two actions share works for neither.

Your terminal or multiplexer can catch a key before Pi sees it. In that case, bind the action to another key. On macOS, `alt` keys work only when the terminal sends Option as Alt. Alt+Shift keys also need a terminal that sends extended keys. See Pi's `docs/terminal-setup.md`.

## Files

pi-subagents keeps its working files in the cache folder, `<agent dir>/cache/pi-subagents`. [`PI_SUBAGENT_CACHE_DIR`](environment-variables.md#folders) names another folder.

| Path in the cache folder | Content | Removed by pi-subagents |
| --- | --- | --- |
| `worktrees/<repo>-<hash>/<child id>/` | [Child worktrees](../worktrees.md) | When the child branch holds all of the work |
| `projects/<project>/sessions/<session id>/prompts/` | The tasks and system prompts that launches wrote | Never |
| `projects/<project>/sessions/<session id>/tree/` | The [message](../messaging.md) log, and a record of the session and each child below it | Never |
| `projects/<project>/sessions/<session id>/swarm/<n>/` | `board.md` and `results/` of a [swarm](../swarm-mode.md) | Never |
| `projects/<project>/background-jobs/` | Records of running [background jobs](../background-jobs.md) | When the job's processes are gone |
| `projects/<project>/transcript-exports/` | [Transcript exports](../observing.md) | When the session that made them ends, or after 24 hours |
| `projects/<project>/verified-runs/<run id>/` | Runs of [LLM-as-a-verifier](../llm-as-a-verifier.md) | Never |
| `llm-verifier/` | Python environment of LLM-as-a-verifier | Never |

`<project>` is the name of the folder that holds `.git`. Outside a repository it is the name of the nearest folder with a `package.json`, or else of the current folder.

Other files live outside the cache folder:

| Path | Content |
| --- | --- |
| The folder of the parent's session file | Session files of the children |
| `<session file>.<kind>`, such as `.inbox` or `.state` | Side files that carry messages and state between sessions |
| `<temp folder>/pi-subagents/sessions/` | Session files of children with `no-session: true`, removed when the child ends |
| `<temp folder>/pi-jobs-<uid>/` | Logs of background jobs. [`PI_JOB_LOG_TEMP_ROOT`](environment-variables.md#folders) names another folder. |
| `.git/pi-subagents/` in your repository | Records of child worktrees |

### What you can delete

Never delete `worktrees/` or the worktree records by hand. A worktree that is still there can hold work that is on no branch. [Worktrees](../worktrees.md) explains how to recover it.

You can delete everything else in the cache folder when nothing uses it any more. Before you delete it, check that no Pi session, child, background job, or LLM-as-a-verifier run is still active. You then lose the swarm boards and results, the ability to message children of old sessions, and any unfinished verifier run. The next LLM-as-a-verifier launch installs its Python environment again.

Leave side files alone while their session file exists, because a resume reads some of them. After you delete a session file in `<agent dir>/sessions`, pi-subagents removes its side files. It does so at the start of a later interactive session, once they are a day old.
