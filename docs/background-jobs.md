# Run commands in the background

Run a dev server or a long test suite in the background, and Pi keeps working while it runs. You can go on typing instead of waiting for the tests.

You need at least one agent. After you [write an agent](agent-definitions.md), run `/reload`.

Ask for a background job in your prompt:

```text
Start the dev server as a background job, then run the login tests against it.
```

Pi can also start a background job on its own, for example when it has other work to do during a long command. When a job ends, Pi sees whether it succeeded and the last lines of its output.

## See what is running

The Jobs panel above the editor counts the running jobs of your session. Press **Alt+Shift+J** to show the two newest jobs. For the full list, type `/jobs` or press **Ctrl+Alt+B**. To change these shortcuts, see [Settings and files](reference/settings.md#keybindings).

`/jobs` lists the jobs of your session and of its running children. It also lists `bash` commands that run in the foreground, marked `fg`. Select a row with the arrow keys, then press a key:

| Key | What it does |
| --- | --- |
| **Enter** | Shows the command and its live output |
| **k** | Stops one of your session's jobs |
| **m** | Sends your message about the job to the session that runs it |
| **b** | Moves a command marked `fg` to the background |

## Stop a job

Ask Pi to stop the job, or do it yourself:

1. Click **[x]** at the end of the job's row in the Jobs panel. You can also select the job in `/jobs` and press **k**.
2. If you like, type the reason, such as "wrong port".
3. To keep Pi from replying now, press **Tab** to choose **Don't wake**.
4. Press **Enter**. To keep the job running, press **Escape** instead.

Pi always learns that you stopped the job. If you see no **[x]**, press **Alt+Shift+J** to open the panel. Pi's `regular` terminal mode has no **[x]**, because it takes no clicks.

You cannot stop a child's job from your session. Press **m** and ask the child to stop it.

A command can end and leave a process behind, such as a server that it started. If Pi's message about the finished job lists processes that still run, ask Pi to stop them when you no longer need them. They also stop when your session ends.

## Move a running command to the background

When a command takes longer than expected, move it to the background. It keeps running and does not start again.

A child with an `idle-timeout` does this by itself when its command is silent for too long ([Wake a stuck child](limits.md#wake-a-stuck-child)).

Do not move a server or a file watcher that a child runs. The child may have no way to stop it, and it does not finish while the command runs.

1. Open `/jobs` and select the command marked `fg`.
2. Press **b**.
3. If you like, type what to do next, such as "Go on with the docs while this runs".
4. Press **Enter**.

You can move commands of your session and of the children that it launched. If a child runs only one `bash` command, you can also ask Pi:

```text
Move docs-worker's build to the background and tell it to go on with the docs.
```

## Keep output and stop leftover commands

The jobs of your session keep running when you press **Escape** or type `/reload`. They stop when you quit Pi or use `/new`, `/resume`, or `/fork`.

- A job has no time limit by default. If a command can hang, ask for one, such as "stop it after 15 minutes". In a child with an `idle-timeout`, a job without its own limit can be stopped at the third message that [wakes the child](limits.md#wake-a-stuck-child) about it.
- A child or a `pi -p` session does not finish on its own while one of its jobs runs. A child that closes itself is told to stop a server or watcher before its final report. If it ends its turn with a job still running, it gets one reminder about that job. It gets none about a job with a time limit, or if it has no `exec_command` tool. Nothing is stopped for it.
- The saved output of a job is deleted when the session ends, and output over 64 MiB loses its beginning. Write output that you want to keep to a file of your own.
- If Pi cannot check which processes remain after a command exits, it still reports the exit. Those processes run until your session ends.
- If Pi crashes or is killed, its jobs stop a few seconds later. A command that you moved to the background can keep running. Check with `ps` before you start it again.
- A program that detaches itself, such as a database that runs as a service, keeps running after your session. Stop it yourself.

## Let a child start jobs

Background jobs use the `exec_command` tool. A child that may launch children already has it and needs only `bash`. For any other child, add it to the `tools` line of its definition, together with `bash`:

```yaml
tools: read, bash, exec_command
```

To keep Pi's default tools and add this one, write `tools: +exec_command`.

To stop an agent from starting jobs, write `deny-tools: exec_command`.
