# Watch children in the Herdr app

Use the [Herdr app](https://herdr.dev) to open a child in its own terminal, watch it work, and type to it. Such a child is called interactive. Children that run in the background do not need the app. The version of Herdr that runs inside a terminal, the Herdr TUI, cannot open interactive children.

## Open a child in its own pane

1. Install the Herdr app on the machine that runs Pi.
2. Open a pane in the app and run `command -v herdr-core`. If it prints nothing, add the folder of `herdr-core` to your `PATH` and open a new pane.
3. Install the [`pair`](examples/agents/pair.md) agent from [Example agents](examples/README.md).
4. Start `pi` in the pane and type:

```text
Use the pair agent to plan the new settings page with me.
```

The child opens beside the parent, or in a new tab if there is no room. Your cursor stays in the parent.

When you are done, ask the child for its report. Then quit Pi in the child's pane to send the report to the parent.

## Work without the app

Outside the app, Pi shows a warning that names the interactive agents you cannot use. To use one in any terminal, set this field in its definition:

```yaml
mode: background
```

## Choose where children open

To keep extra children together when the parent's tab is full, start Pi with:

```bash
PI_SUBAGENT_HERDR_PLACEMENT=grouped pi
```

For one agent, add `env: PI_SUBAGENT_HERDR_PLACEMENT=tab` to its definition instead. That agent then opens in its own tab. The other values are in [Environment variables](reference/environment-variables.md).

## Find background children

Background children open no pane. While they run, the app lists them under the parent. Their terminals do not show the work, so follow it in Pi. [See what your children are doing](observing.md) explains how.
