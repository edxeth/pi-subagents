# Show children in the Herdr app

Interactive children open as terminal panes in the Herdr app.

## Open interactive children as panes

1. Install the [Herdr app](https://herdr.dev) on the machine that runs Pi.
2. Make sure that `herdr-core` is on your `PATH`. It is the program that runs the app's terminals.
3. Open a pane in the Herdr app and start `pi` there.
4. Ask Pi to launch an interactive agent.

An agent is interactive unless its definition sets `mode: background` or uses [LLM-as-a-verifier](llm-as-a-verifier.md).

The child opens beside the parent, or in a new tab when the parent's pane is too small to split. The launch does not move your focus.

The app window can stay closed, for example when you follow the session from the Herdr phone app. The app must still be installed on the machine that runs Pi.

The Herdr TUI is a different program. Interactive children do not work in its panes.

Pi names the child's session after the agent and the title of the launch, such as `(reviewer) Auth review`. While the app is open, a tab that holds only this child gets the same name.

## Work without the Herdr app

Background children work in any terminal. To use an agent outside the Herdr app, set its mode in the [agent definition](agent-definitions.md):

```yaml
mode: background
```

When Pi's UI runs outside a Herdr app pane, interactive agents are unavailable:

- Pi leaves them out of the [roster](agent-definitions.md#write-a-description-the-parent-can-act-on) and shows one warning per session that names them.
- A launch or a resume of an interactive child fails with a message that starts with `Interactive subagents need the Herdr app`.

## Choose where panes open

Set `PI_SUBAGENT_HERDR_PLACEMENT` before you start Pi:

```bash
PI_SUBAGENT_HERDR_PLACEMENT=grouped pi
```

| Value | Where an interactive child opens |
| --- | --- |
| `auto` | In the parent's tab while the panes stay large enough, then in a tab of its own. This is the default. |
| `tab` | Always in a tab of its own. |
| `same-tab` | Always in the parent's tab, however small the panes become. |
| `grouped` | In the parent's tab while the panes stay large enough, then in a tab shared with other children of the same parent. |

If you add a pane of your own to the parent's tab, `auto` stops splitting that tab. The next child gets its own tab.

To override the placement for one agent, set the variable in its definition:

```yaml
env: PI_SUBAGENT_HERDR_PLACEMENT=tab
```

## Set the minimum pane size

`auto` and `grouped` split a pane only when both halves keep at least 50 columns and the pane has at least 12 rows. To keep wider panes, raise the minimum before you start Pi:

```bash
PI_SUBAGENT_HERDR_MIN_COLUMNS=80 PI_SUBAGENT_HERDR_MIN_ROWS=20 pi
```

These two variables apply to the whole parent session. An agent definition cannot change them. Pi checks the size when it launches a child and does not move the child later.

See [environment variables](reference/environment-variables.md) for every variable.

## Find background children

A background child never opens a pane. When the parent runs in a Herdr app pane, the child gets a terminal of its own. The Herdr apps list that terminal under the parent. Open it from the agent list there to watch it. Pi removes the terminal after the child finishes.

To follow children from Pi itself, see [observing children](observing.md).
