# Observing children

You can see what each running child does without asking it.

A child's result arrives by itself when the child finishes. Look at a child to decide whether to step in, not to wait for it.

Tool arguments and command output appear in these views and in transcript exports. They can contain secrets, such as a token in a command line, and nothing removes them.

## Check children from the parent

The parent's model calls `subagent_status`. You can ask for it in a prompt: "Check where auth-builder is." Each call returns one view. These are three of them:

| Arguments | What it shows |
| --- | --- |
| `{}` | One line for each running child and each running member below it, at most 20 |
| `{ "who": "auth-builder" }` | The summary of one member: its state, the running call with its latest output, its background jobs, its context use, its last failure, and its last reply |
| `{ "who": "auth-builder", "steps": "-20" }` | The last 20 steps, one line each |

A line of the first view looks like this:

```text
- auth-builder [a1b2c3d4] (worker) · root/auth-builder · running tools 10m 10s · bash running 10m 10s · 1 job running · ctx 41% · background
```

In `who`, give the child's name, its id, or its tree path. Start with the summary. It gives the numbers of the steps and the ids of the jobs that you can pass in `open`, and it names the next calls to make. A long step or log opens with its start and its end. Pass the `cursor` from the result to read on, or add `search` to see only the matching lines. The [tools reference](reference/tools.md#subagent_status) lists every view and parameter.

A session sees only the members below it: its children, their children, and deeper. It cannot look at its own parent or at a sibling. An [LLM-as-a-verifier](llm-as-a-verifier.md) run does not appear in `subagent_status`. A child with `no-session` has a summary and job logs, but no steps and no transcript.

### Do not poll

Repeated calls that find nothing new return "unchanged". The third such call for the same view in one run ends the parent's turn.

### Signs that a child may be stuck

The list and the summary add these signs to a child. A sign is a fact about the child, not proof of a problem.

| Sign | Meaning |
| --- | --- |
| `repeated 3x: read` | The child made the same call with the same result 3 or more times in a row |
| `failing 3x: bash` | The same call failed 3 or more times in a row |
| `no activity 1m 5s` | No tool runs and the child has been silent for over a minute, or for longer when its thinking level is `medium` or higher |
| `context 92%` | The child has used 90% or more of its context window |

## Alerts about a stuck child

A parent does not have to look. pi-subagents sends it a message when a child looks stuck:

| Alert | Sent when |
| --- | --- |
| Repeated call | The child makes the same call with the same result 5 times in a row, or the same call fails 4 times in a row |
| Idle | A tool call of the child runs and the child shows no activity for 10 minutes |
| Parked | The child ended its turn 10 minutes ago and still waits for its own [background jobs](background-jobs.md) |
| Own jobs | A top-level session ended its turn 10 minutes ago and still waits for its own background jobs |

An alert never stops anything. It names the call or the jobs and lists what the parent can do:

- Do nothing, because a build or a download can be silent for a long time.
- Interrupt the call and give new direction with `subagent_message`. See [Messaging](messaging.md).
- Stop the child with `subagent_kill`, then continue it with `subagent_resume`.

An alert about a child goes only to its direct parent.

These cases send no idle or parked alert:

- The parent waits for the child inside its tool call. It gets no alert of any kind until the wait ends. Set a time limit on such a child instead. See [Limits](limits.md).
- The command prints output all the time, such as `tail -f`. Each new line counts as activity.

### Change the time before an alert

Set `idle-alert` in the agent definition when one agent runs long, silent commands. The value is in seconds:

```yaml
idle-alert: 1800
```

To change the time for every agent without that field, set `PI_SUBAGENT_IDLE_ALERT` before you start Pi:

```sh
PI_SUBAGENT_IDLE_ALERT=1800 pi
```

The value applies to idle and parked alerts. The environment variable also applies to a top-level session's own jobs.

### Turn the alerts off

- For the idle and parked alerts of one agent, set `idle-alert: off` in its definition.
- For all agents without that field, set `PI_SUBAGENT_IDLE_ALERT=off`.
- For every alert, repeated calls included, [turn observation off](#turn-observation-off).

## Watch children yourself

### The Agents panel

While a child runs, Pi shows the Agents panel above the editor. By default, it starts collapsed to one line with the number of running children and the elapsed time:

```text
[+] Agents · 2 running · 12m 40s
```

Expand it to see each child's name, agent, title, model, context use, and current step with the time spent on that step. The expanded panel shows two children and counts the rest.

Toggle the panel with its key, or click the `[+]` mark in Pi's fullscreen mode. The [settings reference](reference/settings.md) lists the default keys and how to change them. Background jobs have [their own panel](background-jobs.md).

### The `/subagents` overlay

Type `/subagents` to see the children of this session and act on them. The footer names the key for each action.

| Tab | What it lists | What you can do |
| --- | --- | --- |
| Running | The children that run now | Open the details, or kill the child after a confirmation |
| Completed | The finished, cancelled, and failed children | Open the details, or resume the child with a follow-up message |
| Agents | The agent definitions that Pi found | Read a definition, or enable or disable it |
| Orchestrator | The state of [orchestrator mode](orchestrator-mode.md), in a top-level session only | Turn the mode on or off |

The details show the settings the child runs with and the path of its session file. When you kill a child, the parent gets a cancelled result. When you disable an agent, pi-subagents writes `enabled: false` into its definition file.

## Export a child's transcript

Use an export when the question needs a long read of a child's work. The parent calls `subagent_status` with `export`:

```json
{ "who": "auth-builder", "export": true }
```

The call returns the path of a new file. The parent can then give that path and one question to another child, so the long read does not fill its own context.

The file has one JSON record per line: prompts, replies, tool calls, and tool results in order. The export leaves out the model's thinking and the system prompt. It cuts the middle out of each tool result or argument over 4 KB.

pi-subagents [deletes the file later](reference/settings.md#files). Copy it if you want to keep it.

## Turn observation off

Set `PI_SUBAGENT_DISABLE_OBSERVATION=1` before you start Pi:

```sh
PI_SUBAGENT_DISABLE_OBSERVATION=1 pi
```

The parent and every session below it then have no `subagent_status` tool and get no alerts. The Agents panel and `/subagents` keep working.

To remove the tool and the alerts from one agent that launches its own children, add `deny-tools: subagent_status` to its definition.
