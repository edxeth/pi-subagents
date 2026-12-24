# Run commands as background jobs

A background job is a shell command that keeps running while the session goes on with its work.

## Choose between `bash` and `exec_command`

The model uses `bash` when it needs the output now, even if the command takes minutes. It uses `exec_command` in these cases:

- The command may run over a minute while another session can message this one, or while the model has other work to do.
- The model acts on the command while it runs, such as a dev server that it probes.
- The model wants a message when another process ends.

The first case matters most for a parent. A parent reads a child's message only after its running tool calls return. A test suite that blocks `bash` for five minutes also blocks the answer to a child's question for five minutes.

You can also ask for a job in your prompt:

```text
Start the dev server as a background job, then run the login tests against it.
```

## Check which sessions have the tool

A session that can launch children has [`exec_command`](reference/tools.md#exec_command). A session in [orchestrator mode](orchestrator-mode.md) does not. Any other child must opt in.

The session also needs an active `bash` tool, because `exec_command` runs the command through it. A permission rule that blocks a `bash` command blocks the same command as a job.

### Opt an agent in

Name `exec_command` in the `tools` field, together with `bash`:

```yaml
tools: read, bash, exec_command
```

To keep Pi's default tools and add this one, write `tools: +exec_command`. A pattern such as `exec_*` or `*` does not opt the agent in.

### Opt an agent out

Write `deny-tools: exec_command`. It wins over `tools` and `spawning`. See the [frontmatter reference](reference/frontmatter.md) for these fields.

## Start a job and get its result

The model calls `exec_command` with a title and a command:

```json
{
	"action": "start",
	"title": "Unit tests for the parser",
	"command": "npm test",
	"timeout": 900
}
```

The call returns at once with a job id such as `j-3f2a` and the path of the log file. The model then keeps working or ends its turn. It does not need to poll.

When the command ends, the session gets an exit message with the exit status and the last 20 lines of the log:

```text
Background job j-3f2a (Unit tests for the parser) exited 0 after 2m 10s: npm test. Whole log:
...
```

The message wakes an idle session. A working session reads it after its current tool calls return. The model must not rely on the result of a job before this message arrives.

The [tools reference](reference/tools.md) lists every parameter.

## Check or stop a job

The model can look at a job that seems stuck:

```json
{ "action": "status", "id": "j-3f2a", "tail": 50 }
```

Without `id`, `status` lists all jobs of the session. To stop a job, the model uses `stop`:

```json
{ "action": "stop", "id": "j-3f2a" }
```

A stop ends the command and the processes it started. A successful stop by the model does not wake the session again.

A command can exit and leave processes running, for example a server that it put in the background. The exit message then names their process ids. The model ends them with `stop` and the same job id. Stop them before you quit, because the end of the session does not.

## When a job ends

A job has no time limit unless the model sets `timeout`, in seconds. Set one for a command that can hang.

| Event | What happens to a running job |
| --- | --- |
| Its `timeout` passes | The job is stopped, and the exit message says that it timed out |
| You press Escape | The job keeps running |
| `/reload` | The job keeps running |
| Quit, `/new`, `/resume`, or `/fork` | The job is stopped |

A `pi -p` session and a child that exits on its own stay open until their jobs end. Stop a server or a watcher when the work is done, or the session does not finish.

If Pi crashes, its jobs can keep running. The next top-level session in the same project stops the ones it can identify and shows a notice.

When a top-level session waits only for its own jobs for a long time, it gets an alert that lists them. See [Observing children](observing.md#alerts-about-a-stuck-child).

Logs are temporary. pi-subagents deletes them when the top-level session ends, and it drops the earlier output of a log that passes 64 MiB. Write output that you want to keep to a file of your own.

## Move a running `bash` call to the background

A `bash` call that takes too long can become a job without a restart. The command keeps running, the call returns, and the session goes on. The exit message goes to the session that ran the command.

You can move a call of the current session or of its direct children:

1. Open `/jobs`.
2. Select the call. Running `bash` calls are marked `fg`.
3. Press `b`.
4. Type a note for the model if you want one, then press Enter.

A parent can move a call of its own child with `subagent_message`:

```json
{
	"to": "docs-worker",
	"kind": "background",
	"message": "The build is slow. Go on with the docs while it runs."
}
```

This message moves a call only when the child runs exactly one `bash` call. Otherwise nothing moves, and the result says why. The child gets the note in both cases. To stop the call instead, send `kind: "interrupt"`, as [Message a running child](messaging.md#interrupt-a-running-call) describes.

These limits apply to a move:

- The child does not need `exec_command` for a move. Without it, nobody can stop the job. It ends by itself, at the `timeout` of the `bash` call, or with the child.
- A call cannot be moved when another extension replaced `bash`.
- If the session's Pi process crashes or is killed, a moved command can keep running, and no later session finds it. Check with `ps` before you start the command again.

## Watch jobs in the Jobs panel

The Jobs panel appears above the editor while jobs of the session run. By default, it starts collapsed to one line:

```text
[+] Jobs · 3 running · 4m 2s
```

Press Alt+Shift+J to expand it. In Pi's fullscreen mode you can also click `[+]`. The expanded panel shows the two newest jobs with their title, id, and running time.

## Manage jobs with `/jobs`

Type `/jobs` or press Ctrl+Alt+B to see the jobs of this session and of every running session below it. Each session lists its running `bash` calls, its running jobs, and its last five ended jobs. Select a job to read its command and its live log.

These keys act on the selected row:

| Key | Works on | What it does |
| --- | --- | --- |
| Enter | Any row | Opens the full view |
| `k` | A running job of this session | Stops the job |
| `m` | A job | Sends your message to the job's session, with the job's facts and newest log lines |
| `b` | A running `bash` call of this session or a direct child | Moves the call to the background |
| Esc | Any view | Goes back, or closes the overlay |

`k` first asks for an optional note to the model. Press Tab to choose whether the stop wakes the session. With **Don't wake**, the model reads about the stop at its next turn. In both cases it is told not to restart the job unless asked.

You cannot stop a child's job from here. Press `m` and ask the child to stop it, which works when the child has `exec_command`. A message about a job of a deeper session goes to your direct child, which is asked to pass it on.

You can change the shortcuts for the panel and the overlay in the [settings reference](reference/settings.md).
