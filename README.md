# pi-subagents

`pi-subagents` is a highly curated multi-agent framework for [Pi agent harness](https://github.com/earendil-works/pi).

It began as a fork of [HazAT/pi-interactive-subagents](https://github.com/HazAT/pi-interactive-subagents), then grew into a monumental refactor: named agents, interactive panes, background workers, async parallelism, blocking agents, child-to-parent communication, forked context, a beautiful TUI widget, orchestrator mode, and much more!

Use it when one agent should hand work to another agent instead of trying to do everything in one transcript. Interactive children open as panes in the Herdr app; background children run headlessly.

https://github.com/user-attachments/assets/e0b97493-6c9b-4710-ba26-a6c08230ba28

## Acknowledgements

Special thanks to [@FasalZein](https://github.com/FasalZein) and [@isthatyousaf](https://github.com/isthatyousaf) — for their contributions, ideas, and for providing access to frontier models like GPT and Claude, which made it possible to experiment and build this extension. Good guys, I owe them a lot!

## 🌐 **Join the Community**

> [!NOTE]
> **Building with AI doesn’t have to be a solo grind.**  
> Join our Discord community to meet other people exploring the latest models, tools, workflows, and ideas: **https://discord.gg/whhrDtCrSS**
>
> We talk about what’s new, what’s useful, and what’s actually worth paying attention to in AI.  
> *And if you want more than conversation,* members also get access to **heavily discounted AI products and services** — including deals on tools like **ChatGPT Plus** and more for just a few dollars.

## Install

```bash
pi install git:github.com/edxeth/pi-subagents
```

`pi-subagents` requires Pi 1.5.1 or later and is tested against Pi 1.8.0.

## The model

A subagent is a named agent file plus a launch policy.

The agent file says who the child is and how it should run. The parent still owns the decision to launch it. The child owns the task it receives.

Two axes matter:

- `interactive` or `background`: where the child runs
- async or sync: whether the parent waits

`interactive` means foreground. Pi starts the child in a herdr-core terminal of its own, and the Herdr app shows it as a pane in the parent's tab or in a tab of its own.

`background` means headless. Pi starts a `pi -p` child process without opening a pane. In a herdr-core terminal, that process runs in a hidden terminal of its own (see [Background children](#background-children)).

Async means the parent gets a “started” result and the child answer comes back later. Sync means the parent waits for the child answer before it continues.

### Interactive children

Interactive children need the Herdr app setup. Start `pi` in a Herdr app pane. Pi checks three things, when it builds the agent list and when it launches or resumes a child:

- Pi runs in a herdr-core terminal: `HC_TERMINAL_ID` is set and the `herdr-core` binary is on `PATH`. herdr-core is the runtime under the Herdr app and the Herdr phone app. See [herdr-core children](#herdr-core-children).
- The Herdr desktop app is installed on this machine: the folder `$HERDR_APP_HOME` exists (`~/.config/herdr-app` when `HERDR_APP_HOME` is unset), or `herdr-app` is on `PATH`. On macOS the app links `~/.local/bin/herdr-app`, a folder that is often not on `PATH`, so there the app home folder is what Pi finds.
- Pi does not run in a Herdr TUI pane: such a pane sets `TERM_PROGRAM=herdr` and `HERDR_PANE_ID`. The Herdr TUI is not supported. A Herdr app pane whose herdr-core server was started from a Herdr TUI pane inherits that pane's `HERDR_PANE_ID`, but its `TERM_PROGRAM` names the app's terminal, so it passes.

An interactive agent is an agent without `mode: background`, including an agent with no `mode` line, since `interactive` is the default. `llm-as-a-verifier` agents always run in the background and are never interactive. In a session with a UI that is outside the Herdr app setup:

- The agent list in the system prompt leaves interactive agents out, so the model is never offered them. The `/subagents` view still lists them for you.
- Once per session, when Pi first builds that list and it left at least one agent out, Pi shows a warning that names those agents. A `/reload` does not show it again:

  ```text
  Interactive subagents need the Herdr app (herdr-core + herdr-app); the Herdr TUI is not supported. Start Pi in a Herdr app pane to use reviewer, scout. Get Herdr: https://herdr.dev
  ```

- A `subagent` launch of an interactive agent fails with the same text, naming that agent, and starts nothing. This holds also when the launch asks for `background: true`. Earlier versions ran such a launch as a background child instead.
- A `subagent_resume` of an interactive child, or a resume from `/subagents`, fails with the same text.

To use an agent outside the Herdr app, give it `mode: background`.

A session without a UI (`pi -p`, `--mode json`, and every background child) is not affected: it lists every agent and launches each one as a background child. Its `subagent_resume` of an interactive child still needs a herdr-core terminal and otherwise fails with this error:

```text
Interactive subagents need a herdr-core terminal. Start pi in a herdr-core terminal (a Herdr app pane, or `hc run pi`).
```

When the launch command cannot be sent to the terminal a launch or resume just created, Pi closes that terminal and reports the send error, so no empty pane stays open.

By default, the first children share the parent's tab while every pane stays readable, and each further child opens in a tab of its own. See [Placement](#placement).

### Orchestrator mode

You can turn the parent session into an orchestrator — an agent that can only
delegate. It launches sub-agents, waits for results, and synthesizes answers.
It cannot read files, run commands, edit code, or search the codebase itself.

#### Why orchestrator mode exists

Models default to doing work themselves. Given the chance, they read the file,
write the fix, run the test. That works for single-agent tasks. For
multi-agent workflows it defeats the purpose — you pay for two agents to race
each other, and the parent floods its context with execution details instead
of staying focused on coordination.

Every production multi-agent framework hits this same limit. Anthropic's
Claude Code has `COORDINATOR_MODE` with the same mechanism: restricted tool
set, replacement system prompt, worker isolation. OpenAI Codex users file
issues asking for a mode where the main agent "cannot execute, only
delegate." The ADCS delegation chain spec encodes it as a scope-intersection
invariant: each hop narrows permissions, never widens.

The research calls it brain/hands separation. The orchestrator holds the
plan. Workers hold the execution context. You keep them apart because mixing
them makes both worse — the orchestrator loses sight of the plan when it
starts reading files, and workers get confused about their role when they see
orchestrator-level strategy in their context.

#### When to use it

Orchestrator mode shines on tasks that decompose into parallel work:
independent research questions, multiple implementation targets, verify-after-
write cycles. The orchestrator defines the structure, dispatches each piece
to the right agent, reads results, and writes the next round of instructions.

Simple requests do not benefit. A single sub-agent handles those faster.

#### How to use it

Open `/subagents` or press `Alt+S` (the default [key](#keybindings)), then select Orchestrator. You can turn
the mode on or off in the current conversation, or start a fresh conversation.
Switching in place keeps your conversation. Starting fresh leaves the old
conversation available through `/resume`.

If Pi or any sub-agents are working, wait for them to finish or stop them
before switching. Pi remembers the mode when you reopen the conversation.

You can also choose whether new conversations start in orchestrator mode.
Changing this default does not change existing conversations. The environment
variable below overrides this default, but not a conversation's saved choice.
The default is saved as `orchestratorDefault` in `pi-subagents.json` in Pi's
agent dir (`~/.pi/agent` unless `PI_CODING_AGENT_DIR` or `--agent-dir` names
another), the file that also keeps which [panels above the editor](#ui) are
collapsed. A value there that is not `true` or `false` means off, without a
notice; a bad `PI_ORCHESTRATOR_MODE` is shown when the session starts.

```bash
PI_ORCHESTRATOR_MODE=1 pi
```

To use it by default for new conversations, add this to your shell configuration:

```bash
export PI_ORCHESTRATOR_MODE=1
```

Enable that and two things change:

1. **Tool restriction.** Removes read, bash, edit, write,
   grep, find, and every other tool except subagent,
   subagent_kill, subagent_resume, subagent_message, subagent_status. The LLMs cannot call what they cannot see.
2. **System prompt replacement.** Pi's "expert coding assistant" prompt gets
   replaced with one that defines the orchestrator role: decompose, delegate,
   synthesize. The replacement preserves Pi's `APPEND_SYSTEM.md` content.

Children do not inherit the parent agent's role or system prompt. Each child
runs as a separate Pi process with its own agent definition and prompt chain.

### Swarm mode

Swarm mode asks the top-level session to lead one task as a swarm: it looks
first, gives each task one owner and a focused check, and keeps a board on
disk. It runs independent tasks together unless they compete for a shared
resource. The slot limit is a ceiling, not a target. Working
alone stays the default, and nothing is added to the system prompt: the
instructions arrive once, as a hidden message in front of your task.

| Command | What it does |
| --- | --- |
| `/swarm <task>` | Starts a swarm with a new board and sends the instructions followed by your task. If a swarm is active, adds your task to the same board without repeating the instructions. In both cases Pi handles the task as typed, so a leading `/skill:` command or prompt template expands. |
| `/swarm stop` | Turns swarm mode off and tells the lead to start no new tasks for the swarm. Subagents that still run keep running. With no swarm active it only says so. |
| `/swarm` | Shows whether a swarm is active, its board, and the usage. Changes nothing. |

After agreeing on a plan, type `/swarm go`. The word `go` is ordinary input,
not a special command. The lead uses the conversation to understand the task
and asks before starting work if the goal is unclear. If you invoke a skill or
workflow, its steps, constraints and completion criteria take precedence over
the swarm's coordination rules.

The board records the initial request only if it fits on one line of at most
100 characters without a pipe (`|`). The lead records references and decisions
needed to resume rather than rewriting the request.

The board and the children's result files are working files outside the
repository, in the session's folder of the
[cache folder](#where-pi-subagents-keeps-its-files):
`.../sessions/<session id>/swarm/<n>/board.md` and `.../swarm/<n>/results/`,
where `n` counts the swarms of the session. Nothing removes these files, and
you may delete them at any time: a swarm whose board
is gone turns off with a notification the next time the session starts, the
lead's run settles, or you run `/swarm`. Outside the repository, a [worktree child](#the-worktree-note) can read the
board and write its result. The lead alone edits the board, one row per task
with its files, what it waits for, agent, child, state (`todo`, `running`,
`done`, `failed`, `dropped`) and result. The lead adds newly discovered work only when your goal requires it,
keeps related fixes with the original owner when practical, and reports
optional follow-ups separately. Further requests go on the same board. The instructions name the session's
spawn width limit: 16 unless `PI_SUBAGENT_MAX_SPAWN_WIDTH` raises it or
`PI_SUBAGENT_SPAWN_WIDTH` lowers it.

A swarm started after an earlier one of the same conversation gets a short
message with the new board, results folder and limit, not a second copy of
the instructions, as long as the first copy is still in the conversation.

While the lead is busy, `/swarm` takes one switch (a start or a stop) per run:
Pi delivers queued messages in its own order, so a second switch could reach
the lead before the task of the first. A second `/swarm <task>` that would start
a swarm, or `/swarm stop`, in the same run changes nothing and says that the
lead has not read the last `/swarm` yet; run it again when the lead's turn
ends. Adding a task to an active swarm is not a switch and always goes
through.

A swarm turns off by itself once its board is finished: the table has at least
one task row, every row is `done` or `dropped`, and no child of the session
still runs (a verifier run of another session that this session only watches
does not count). Pi checks that each time the lead's run settles and tells you
in one notification. After the header, every line with an unescaped `|` is a
row, with or without a leading pipe; a board it cannot read as that table
keeps the swarm on. Pi warns once per board and reason until you reload or
restart Pi. Fix the table so Pi can detect completion or ask the lead to
continue. Escape literal pipes inside cells as `\|`.

The lead's run does not end early while the board has work left. When a run
of the lead has ended (not stopped with Escape, not ended by an error), the
board can be read, has at least one row and is not finished, no child of
the session runs and none of the lead's own background jobs
([`exec_command`](#long-commands-while-a-child-can-ask-exec_command)) runs, Pi sends one short message that counts the open rows
(`todo`, `running`, `failed`) and asks the lead to go on with them, drop them
with a reason, or ask you and end its turn. When rows are marked `running`,
the message adds that no subagent this Pi process started still runs, and
that the lead checks that such a row's child ended before it resumes it with
`subagent_resume` or relaunches it: a child can outlive a crash of the lead,
and a `parent-close-policy: continue` child runs on after its parent exits.

A child counts as running when this Pi process started it and it has not
ended, or, only when this process runs none, when its record in the session's
tree folder says it runs and one `ps` call lists its process as no zombie,
started at most 2 seconds after the record was written; a process id reused
later than that does not count. When `ps` cannot be read, every such record
counts. While children that this Pi process did not start still run (after a
restart of the lead, or a `parent-close-policy: continue` child), Pi does not
ask the lead to go on and leaves the swarm on; it tells you once, and looks
again when a later run of the lead ends. With `PI_SUBAGENT_DISABLE_MESSAGING=1`
children keep no record, so Pi cannot see one that outlived the lead.

Pi asks at most once per board state, the state of every row in order, for
each swarm on the branch you are on: the message itself, stored in the
session, is the record, so a crash before Pi stores it spends no ask, and Pi
does not ask again for a state it asked about since the swarm started, also
after the session is resumed in a new process; neither a lead that will not go
on, nor one that moves rows back and forth, nor an outer loop that restarts Pi
makes it ask forever. A `/tree` move to a point before an ask leaves a branch
without that record, and Pi can ask there again. A message can reach the lead
after it went stale: a child's report finished the board, `/swarm stop` came,
or a `/tree` move made another swarm active. Pi judges it at the first model
request that carries it, and a stale one gets a short note right after it in
every request, which tells the lead it no longer applies. When the lead stops on
a state Pi already asked about, Pi tells you once and leaves the swarm on: give
it more work with `/swarm <task>` or end it with `/swarm stop`.

A reboot ends the lead and its children; a crash of the lead alone can leave
children running. Nothing starts Pi again: resume the session
(`pi --session <file>` or `pi -c`) yourself or from a service or job that you
set up. The swarm state, the board, the results and each child's session are
files that survive it.

Swarm mode survives `/reload`, resuming the session and `/tree` navigation:
the session records each change, and the branch you are on decides whether a
swarm is active. When the instructions are no longer in the conversation of an
active swarm, after a compaction, a `/tree` move onto a compaction, or a
session start, one copy comes back with the lines "The swarm is still active.
Read the board again before you act. A row marked running whose child no
longer runs needs subagent_resume or a relaunch."; this starts no run. A compaction
summary is text the model wrote and can quote the instructions, so the lead or
a forked child may meet them a second time there. A forked child never sees
the swarm instructions, the restart message or the stop message in its copy of
the conversation. A `/fork` or `/clone` of the session starts with swarm mode
off: the swarm and its board belong to the session that started it.

Swarm mode assumes one live Pi process per session: two processes on the same
saved session each keep their own swarm switch and their own count of running
subagents (see `root-owner.lock` in [Messaging anyone in the tree](#messaging-anyone-in-the-tree)).

`/swarm` refuses, and creates nothing:

- in orchestrator mode, because the lead of a swarm reads, writes and runs
  commands itself; turn orchestrator mode off first;
- in a session without a session file (`--no-session`);
- when the cache folder lies inside a checkout of the repository, where a
  worktree child would use its own copy of the board; point `PI_SUBAGENT_CACHE_DIR`
  elsewhere;
- when Git fails to read the repository of the session's folder, so that
  check cannot be made; the message names Git's error;
- when a folder above the session's folder holds a `.git` entry that Git does
  not see from the session's folder (for example because of
  `GIT_CEILING_DIRECTORIES`): a child that runs in that checkout would see it,
  so the board's safety cannot be established; the message names the folder;
- in a child session: the command exists only in the top-level session.

Orchestrator mode changes what the parent session is for as long as it is on:
it removes the parent's own tools and replaces its system prompt. Swarm mode
keeps the session's tools and prompt and only gives it a way of working for
one task, which ends when the board is finished or you stop it.

## Agent definitions

Agents live here:

- `.pi/agents/` in the project
- `~/.pi/agent/agents/` globally, or `$PI_CODING_AGENT_DIR/agents/` when that env var is set

Pi loads project agents only when the parent trusts the project and has either a saved approval or the `--approve` option. A session-only trust choice does not enable project agents, verifier profiles, or verifier criteria. In a trusted project, a project agent overrides a global agent of the same name. In an untrusted project, the global definition stays in effect.

A minimal agent:

```md
---
name: scout
description: Inspect the codebase and report the relevant files.
mode: background
auto-exit: true
tools: read,grep,find,ls
---

You are a codebase scout. Find the relevant files, read enough to be useful, and return a concise map of what matters.
```

The `description` matters. Pi uses it for ambient awareness, explained next.

For a fuller example of the intended style, see the [scout agent gist by edxeth](https://gist.github.com/edxeth/11b6a6cdf7c6068771a5e3f96ab5e34b). It shows the shape this package works best with: a sharp role, an explicit contract, and little room for interpretation.

### Frontmatter reference

| Field | Default | What it controls |
| --- | --- | --- |
| `name` | filename | Stable agent name used by `agent: "..."` |
| `description` | unset | One-line routing hint for ambient awareness. One pair of matching surrounding quotes (`"..."` or `'...'`) is removed, so quoting for YAML highlighting adds nothing to the roster; inner text is kept as written, without escape handling |
| `enabled` | `true` | Set `false` to hide and block the agent. `Space` on the `/subagents` Agents tab flips this value in the agent file |
| `model` | Pi default | Child default model, including optional thinking suffix. A colon suffix is a thinking level only when it is a Pi thinking level (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) and the whole ref is not a registered model ID; other tags such as `qwen3:32b`, `:latest`, or `:free` stay part of the model ID. When unset, the child inherits the parent's model. |
| `thinking` | model default | Child thinking level. When unset, the child inherits the parent's thinking level. |
| `allow-model-override` | `true` | Whether the parent Pi session may launch or resume this agent with a different model or thinking level. Leave it alone if you want to choose models per task from the parent chat. Set `false` when this agent should always use the model written in its file. |
| `allowed-models` | unset | Extra exact model refs the parent may choose when `allow-model-override` is enabled. The agent `model` is implicitly allowed and does not need to be repeated. `provider/model` allows any thinking level for that model, but not a tagged variant such as `provider/model:latest`; `provider/model:thinking` allows only that thinking level. |
| `cwd` | parent cwd | Working directory for the child |
| `extensions` | `all` | Which extension code loads in the child: `all`, `none`, or a comma-separated allowlist |
| `tools` | `all` | Child tool availability: `all`, `none`, a comma-separated allowlist of Pi tool names and `*` patterns, or a list of only `+name`/`-name` entries that changes Pi's default selection. Lists may include built-in, extension/custom, and protocol tools. `none` disables built-in tools while preserving extension/custom tools unless denied. Naming `exec_command` exactly gives it to a child without `spawning` (see [`exec_command`](#long-commands-while-a-child-can-ask-exec_command)). See [Child tools and extensions](#child-tools-and-extensions). |
| `deny-tools` | unset | Final comma-separated tool names to remove from the child after built-in tools, extensions, and protocol tools are selected |
| `skills` | `all` | Child skill availability: `all`, `none`, or a comma-separated allowlist resolved by skill name, where `@project` adds the project's skills at each launch (see [Project skills](#project-skills-project)). Entries may carry a visibility annotation: `name=auto` advertises the skill in the child's system prompt even when its frontmatter disables model invocation; `name=manual` hides it from that child only. |
| `inject-skills` | unset | Comma-separated skills to load into the child prompt before the task |
| `no-context-files` | `false` | Skip project context-file discovery in the child, including `AGENTS.override.md`, `AGENTS.md`, and `CLAUDE.md`. Pi loads these files independently of project approval. |
| `inherit-append-system` | `false` | Load `APPEND_SYSTEM.md` from the agent configuration folder, not from the project |
| `no-session` | `false` | Use an ephemeral child session file and delete it after completion |
| `trust-project` | `false` | Whether interactive child launches pass Pi's `--approve` flag and trust project-local files/settings. Background children always generate `--no-approve` for safety; use `flags` only as an explicit advanced override. |
| `auto-exit` | `false` | Close the child after a normal completion. Background launches always use `true`; `false` is ignored there. |
| `worktree` | unset | `true` runs the child in its own Git worktree, started from a snapshot of the parent checkout, and hands back a branch. Where no worktree can exist, the child runs in its folder and the launch result says so. `false` keeps the child in the parent checkout, also when `PI_SUBAGENT_WORKTREE=1`. Unset means `PI_SUBAGENT_WORKTREE` decides. Any other value fails to load, because a typo must not turn isolation off. `llm-as-a-verifier` agents ignore it. See [Child worktrees](#child-worktrees). |
| `system-prompt` | task body | `append` adds the agent body to the child's own Pi system prompt (Pi's default unless the agent configuration folder contains `SYSTEM.md`); `replace` replaces that base prompt with the agent body. The parent agent's system prompt is never inherited. |
| `session-mode` | `lineage-only` | `standalone`, `lineage-only`, or `fork` |
| `flags` | unset | Extra CLI flags passed to the child pi process (e.g. `--verbose` or `--some-custom-flag`). Appended after all generated args — last-wins semantics against conflicting generated args, including `--approve` / `--no-approve`. Use only as an advanced escape hatch for extension-registered flags or pi built-in flags not covered by other frontmatter fields. |
| `env` | unset | Line-based `KEY=VALUE` pairs passed as environment variables to the child process. Use YAML block syntax for values with commas or `=`. `PI_CODING_AGENT_DIR` is special: when set here, it is resolved before launch and becomes the child's Pi config/session root. `~/` is expanded. Internal PI vars such as PI\_SUBAGENT\_\* still take precedence if names conflict. |
| `deny-env` | unset | Comma- or newline-separated environment variable names that the child does not inherit from the parent. `*` is a wildcard. Names that match nothing are ignored. Values set with `env` are never filtered. |
| `task-expansion` | unset | Set `shell` when the task may include shell placeholders that Pi resolves before launch. Pi runs each placeholder from the child's target `cwd`, gives it 30 seconds, replaces it with captured output, and gives that prepared task to the child. The command receives `PI_WORKSPACE`; long output is cut with `[output truncated]`. Leave unset unless you trust the task text to execute shell commands. |
| `context-warn-threshold` | `off` | Send the sub-agent a wrap-up warning when its context window reaches this percentage (`1%`–`99%`). Two more warnings follow at each `context-warn-step` above it. Example: `80%` warns at 80%, 85%, and 90%. |
| `context-warn-step` | `5%` | The percentage gap between each warning (minimum `1%`). A warning above 99% moves down to 99% so it still arrives before compaction. Decimals round down. |
| `report-context-usage` | `true` | Add the child's final context use to the result that the parent receives. |
| `timeout` | unset | Whole seconds for the whole run. Pi stops the child at this limit. Omit for no limit. |
| `idle-timeout` | unset | Whole seconds without output from the child. Pi stops the child at this limit. A wait for the parent's answer to a question is not silence until the reply deadline; see [Waiting for the answer](#waiting-for-the-answer). Omit for no limit. |
| `idle-alert` | `PI_SUBAGENT_IDLE_ALERT` (600) | Whole seconds a child may stay silent inside one of its own tool calls before its parent gets an idle alert, or `off`; follow-up alerts come at 3 and 9 times that silence. The same limit applies to how long a child stays [parked on its background jobs](#parked-alerts-a-child-that-waits-for-its-background-jobs). It only notifies: nothing is stopped. Set `off` for an agent that waits for a person, such as one that asks the user. It wins over the parent's `PI_SUBAGENT_IDLE_ALERT`; a resume keeps it. Any other value fails to load. See [Stuck signs and needs-attention alerts](#stuck-signs-and-needs-attention-alerts). |
| `reply-deadline` | `600` | Whole seconds a child may wait for its parent's answer to a question, counted from when it asked. At the deadline the run ends as "needs input". It is separate from `timeout`, which still stops the child first when it comes first; `idle-timeout` counts the wait as progress up to the deadline. See [Waiting for the answer](#waiting-for-the-answer). |
| `llm-as-a-verifier` | `false` | `true` turns every launch into a best-of-N run: several attempts in isolated git worktrees, an LLM verifier picks the best one, the parent gets one result. See [LLM-as-a-verifier](#llm-as-a-verifier). |
| `llm-as-a-verifier-candidates` | `3` | Number of attempts per launch. Integer `>= 2`; the upper bound is the launching session's spawn-width limit (16, unless the operator raises the top-level session's limit with `PI_SUBAGENT_MAX_SPAWN_WIDTH`). Each attempt holds one of that session's slots. |
| `llm-as-a-verifier-model` | the `default` profile | The verifier model: `provider/model[:thinking]` (example: `deepseek/deepseek-v4-flash:high`) or a profile name (example: `fast` loads `.pi/agents/verifiers/fast.md`). The backend must return API logprobs. |
| `llm-as-a-verifier-criteria` | `generic` | What the verifier judges by: a built-in name (`generic`, `code-change`, `research`), your own criteria file by name (`fix-focus` loads `.pi/agents/criteria/fix-focus.md`), or a path. |
| `timeout-warn-threshold` | `false` | Reserve the remainder of the first threatened limit for reporting. At this percentage (`1%`–`99%`), the parent interrupts the active child and restarts the same session in report-only mode. `true` means `80%`. Decimals round down. Any other value turns the policy off. |
| `on-timeout` | `report` | What the parent can do after a limit stops the child. `report` keeps `subagent_resume` available, and the new run gets the same limits. `block-resume` refuses the resume. Any other value fails to load. |
| `spawning` | `false` | Let this child launch subagents of its own. `true` lets it launch any agent. A comma-separated list of agent names (for example `spawning: researcher, reviewer`) lets it launch only those agents. |
| `spawn-depth` | `1` | How many levels of subagents may run below this child. Each subagent it launches gets one less. A subagent left with `0` has no launching tools, so the chain stops. Omit to use the default. |
| `spawn-width` | omitted | The most subagents this child may run at the same time. Must be a positive whole number. Omit for the child default of 16, which is also the most any child may run: a child session stays at 16 or below whatever its parent's limit is. |
| `message-to` | `parent, children` | Whom this agent may send a message with `subagent_message`. A comma-separated list of selectors; see [Message rules](#message-rules). `none` removes the tool. Example: `message-to: parent, siblings:reviewer`. |
| `message-from` | `parent, children` | Who may send a message to this agent. Same selectors as `message-to`. Example: `message-from: all, -siblings:worker`. A message passes only when the sender's `message-to` and the receiver's `message-from` both allow it. |
| `visible-to` | `all` | Who may launch this agent: `all` (anyone), `root` (only the top-level session), or a comma-separated list of agent names. |
| `async` | `true` | `false` makes the launch sync |
| `mode` | `interactive` | `interactive` pane or `background` process. An agent with no `mode` line is interactive. In a session with a UI, an interactive agent needs the Herdr app setup: outside it, the agent is left out of the model's agent list and its launch fails (see [Interactive children](#interactive-children)). Set `background` to use the agent anywhere. `llm-as-a-verifier` agents always run in the background |
| `parent-close-policy` | `terminate` | What happens to the child when the parent session exits: `terminate` (kill) or `continue` (leave running) |

Use YAML block syntax for more than one env var:

```yaml
env: |
  PI_CODING_AGENT_DIR=~/.pi-scout/agent
  PI_SAFETYNET_DEFAULT_MODE=explore
  SOME_VALUE=value,with,commas
```

Pi splits `env` by line. It does not split values by comma. When you set `PI_CODING_AGENT_DIR`, the child uses that directory for its Pi config and sessions. For per-agent placement, set `PI_SUBAGENT_HERDR_PLACEMENT` here. The parent reads placement before the child terminal exists. See [Placement](#placement).

Children inherit every environment variable from the parent Pi process, in every launch mode. This includes API keys and tokens that you exported before you started Pi. `deny-env` in an agent file removes names from this inheritance. You can also set `PI_SUBAGENT_ENV_DENY` in the parent environment. Both lists apply.

`trust-project` controls Pi's project-local trust boundary for resources such as settings, extensions, skills, prompt templates, and themes. It does not let project files replace the child's base or appended system instructions. The default `false` passes `--no-approve`, even when the parent project was previously approved. Project context files are separate: Pi still loads applicable `AGENTS.override.md`, `AGENTS.md`, or `CLAUDE.md` files unless `no-context-files: true` passes `--no-context-files`. Background children always generate `--no-approve`; `flags` is the explicit advanced escape hatch if you need to override that safety default.

`task-expansion: shell` prepares task context before launch for small models that should not have to plan tool calls. It is opt-in because the parent task text becomes shell input and runs in the parent Pi process before the child starts. Commands execute in source order from the child's effective `cwd`; each placeholder gets 30 seconds before Pi inserts a timeout diagnostic. Use `$PI_WORKSPACE` or `${PI_WORKSPACE}` inside the shell command to read the workspace path from the environment. This explicit opt-in works in every parent mode, including orchestrator mode. Use explicit shell placeholders:

````md
Summarize the files changed.

Inline status: !`git status --short`

Changed files:
```!
git diff --name-only
```

Follow these conventions:
!`cat daily-git-brief.md`
````

Pi expands those placeholders into command output before writing the child task artifact. Ordinary Markdown code fences are treated as literal examples, so inline placeholders inside language-tagged code fences such as `sh` or `text` do not execute. Plain standalone lines like `!git status` are not expanded; use inline ``!`git status` `` or a fenced shell command block. Because project-local agent files can opt into this behavior, only use `task-expansion: shell` in agents whose launch tasks you trust to become shell input.

`context-warn-threshold` turns on context warnings for a child agent. The child process checks how full its context window is after each completed model turn, once the full tool-result batch is visible, and again when the agent finishes. If the total crosses a threshold, the child sends itself a warning for the next model turn.

Warnings are advisory: the model needs another successful turn to act on one. A single unbounded tool batch can jump from below the first threshold directly into Pi's native compaction or context-overflow recovery before the child can wrap up. Keep tool output bounded; the warning policy does not replace output truncation or Pi's compaction safeguards.

Each warning shows the token count and the percentage, for example `160K/200K tokens (80.0%)`. The three warnings get more urgent, so the child stops new work and returns its best result before the context compacts.

Both fields take whole percentages. Decimal values round down. Omit the field, or set `context-warn-threshold: off`, to turn the warnings off.

```yaml
---
name: researcher
context-warn-threshold: 80%
---
```

With the default `5%` step, `80%` warns at 80%, 85%, and 90%. Set `context-warn-step: 10%` to space them at 80%, 90%, and 99%. (The third lands at 100%, so it moves down to 99% to arrive before compaction.) If usage crosses two or more thresholds in one turn, Pi sends only the most urgent one. The child holds each warning only while its usage stays at or above that percentage. A reload at the same usage does not repeat a warning, but a drop below the threshold — after compaction, for example — releases it, so a child that keeps working is never left without warnings.

A child that wraps up on the **last** warning did what it was told, so the parent must not read the short result as a premature exit. Pi marks that case in the result it sends to the parent:

```text
Sub-agent context: 182K/200K tokens (91%) used at finish. It stopped early as
instructed by its context-warning policy: check what is unfinished and launch a
fresh sub-agent for it if needed. A short or partial report here is expected and
not a failure. Do not resume this session; resuming re-does already-summarized
work and wastes a turn.
```

Only the last warning counts. A child that sees an earlier warning and then finishes its work normally is reported as an ordinary completion, and stays resumable. A child that fails with a provider error is reported as a failure, never as an instructed wrap-up.

A child that fails after the last warning is a failure, not a wrap-up, so the parent keeps the cheap retry. Its result says the context window is spent and that a fresh sub-agent is usually better, and `subagent_resume` still works on it. Only a warning-driven wrap-up is blocked.

Warnings only ever come in three stages, and the last stage is the one that says to stop. A setting that cannot reach three stages, such as `context-warn-threshold: 99%`, still warns the child but never blocks it, because the child was never told to stop.

Warned results also omit the `Resume: subagent_resume …` line, and the `Session:` line with it, so the parent is not invited to a resume that the block below refuses.

`report-context-usage: false` hides the token counts but still reports the early stop, because a parent that does not know the reason resumes a child that cannot work.

`subagent_resume` also refuses such a session, because resuming it gives the child no room to work. You can still resume it yourself from the `/subagents` overlay.

### Stop a runaway child with time limits

Every child runs with no time limit. `timeout` and `idle-timeout` are two separate limits. You can set one, both, or neither.

```yaml
---
name: scout
timeout: 900
idle-timeout: 180
timeout-warn-threshold: 80%
---
```

`timeout` is a clock on the whole run. It starts when the child process or pane launch begins. Inherited fork history consumes zero seconds of this clock. Use it for a child that can work forever without finishing.

`idle-timeout` measures time without output. Use it for a child that stops working and never reports, for example one that waits inside a tool that never returns.

Only the child's own work counts as output. Its messages and completed tool results count. A message that Pi writes into the child's session does not count.

When `idle-timeout` is set, the child also records its progress at most once per second in a sidecar file: each message the child finishes and each tool call it completes, including nested calls inside tools such as codemode or an `exec` adapter. So progress counts for ephemeral `no-session` children without a JSONL file, and for nested calls that write no transcript entry until their script returns. Time inside an individual call counts as silence until it completes, so a hung call keeps consuming the idle budget. The one exception is a wait for the parent's answer to a question (see [Waiting for the answer](#waiting-for-the-answer)): while the child waits, in `subagent_wait_answer` or with its interactive pane held open, it declares the wait in a second sidecar file, `<session file>.wait`, with the question id, the reply deadline and the instant its run started. The record exists only while the wait lasts; when the wait ends, the child replaces it with `<session file>.wait-end`, which also holds the instant the wait ended. The parent reads both whenever it checks the idle clock (every second for a background child, at each idle deadline for a child in a pane) and counts the wait as progress up to that moment, the end of the wait or the reply deadline, whichever comes first, so neither the idle limit nor its `timeout-warn-threshold` fires during the wait, and a wait that begins and ends between two checks still counts. When the wait ends, the idle clock runs again from that moment; a child that still waits after its deadline counts as silent from the deadline on, so the parent stops it `idle-timeout` seconds later. A record from another run of the same session (one left by a run stopped during its wait, then resumed) is ignored, and the parent removes the records its run left behind when it sees that run end. An open question alone is not a wait: a child that asked and keeps working gets no extra time. `timeout` still counts the wait.

The hung-call rule is the purpose of the field. A child stuck inside a tool call is what `idle-timeout` catches. But a slow build still looks like silence while its current call is running. Set `idle-timeout` higher than the slowest individual tool call the child makes.

The idle clock starts at launch, not at the child's first word. A child that hangs before it says anything must also be caught. Set the value high enough for the process start and the first model reply. A few tens of seconds is the smallest useful value.

Both fields take whole seconds. If the value is not a positive whole number, the agent file fails to load. A typo must not become "no limit", because that is the problem the field prevents.

Both limits work for a background child and for a child in a pane. For a background child, Pi sends `SIGTERM` to the process group. Five seconds later Pi sends `SIGKILL`, but only while the process group may still hold a running process. Pi reports the result only after the group has stopped. A group that holds only defunct (zombie) processes counts as stopped, because no signal can remove them and they cannot run. Pi tells zombies from running processes with `ps` on Linux and macOS. Where `ps` is missing, fails, or prints output Pi cannot read, Pi cannot prove the group stopped. The `SIGKILL` never waits for a `ps` scan, and the cleanup deadline is fixed from the first `SIGTERM`: the five-second grace plus one second, whether or not the child process ever exits. At that deadline Pi delivers the result with the kill marked as unconfirmed. The parent message warns that processes may still run, and a result with an unconfirmed kill is never filed as a completion, also for an abort or a wrap-up where no limit expired. In a wrap-up Pi starts no continuation beside a group that may still run. For a child in a pane, Pi closes the pane, because there is no separate process to signal. If the close fails, Pi tries again. If every try fails, the result says so.

When both limits are set, neither resets the other. The first hard limit reached stops the child. If `timeout-warn-threshold` is enabled, the first soft threshold reached starts one wrap-up phase; the other soft threshold no longer starts a second one.

#### Reserve time for a final report

`timeout-warn-threshold` is off until you set it. It is an enforced soft deadline, not a queued advisory steer.

The child receives its clock contract before its first model call. It includes the launch timestamp and says explicitly that inherited or forked conversation consumed zero seconds. The child must use the supplied timestamps instead of estimating elapsed work from transcript length.

With Pi 0.86 and later, pi-subagents adds the contract to `systemPromptOptions.sections` under `subagent_time_budget`. Pi renders it with the base prompt, structured skills, and sections added by other extensions. Pi 0.85 uses a compatibility path that appends the contract to the assembled prompt.

At the threshold, the parent acts from its own process:

1. For a background child, it terminates the child process group.
2. For an interactive child, it closes the child pane.
3. It reopens the same session with forced auto-exit and a report-only prompt.
4. The child extension blocks every new tool call in that continuation.
5. The original hard deadline stays fixed. Restart time comes out of the reserved remainder.

This is why a long-running tool or custom TUI cannot suppress the wrap-up. Pi normally delivers a steer only after active tool calls finish, and synchronous child code can block the child's event loop. The parent does not wait for either path.

The wrap-up child reads a standalone message shaped like this:

```text
This clock belongs to the current logical sub-agent run. A process restart for
wrap-up does not reset it. Conversation inherited or forked when the original
child was launched consumed zero seconds of it. The elapsed and remaining values
below are authoritative; do not infer time from the transcript.

Time limit: you have been running for 720s, and your limit is 900s for this
whole run. About 180s remain. At the limit the system stops you, and work you
did not report is lost. Stop taking on new work. Report your result now, even
if it is incomplete.

The parent runtime interrupted your previous active operation at the warning
threshold so the remaining time is reserved for this report. Do not retry the
interrupted tool, call any tool, or begin new work. Summarize
only the committed work visible in this session and report what remains
unfinished.
```

For `idle-timeout`, the hard deadline that triggered the wrap-up is pinned. Output from the report-only continuation does not buy a fresh full idle interval.

`no-session: true` remains ephemeral. When this policy is enabled, Pi temporarily persists that child to its private session path so it can restart after the interrupt, then deletes the file after the final result. The parent still does not expose a resumable session.

If the wrap-up completes, the parent receives a result such as:

```text
Sub-agent "scout" completed its time-limit wrap-up (12m 3s). The parent
interrupted its active operation at 80% of its whole-run limit so the remaining
time was reserved for this report. A short or partial report is expected; check
what remains unfinished.

Mapped the auth flow. The session layer still needs verification.
```

The wrap-up is a normal completion, not a hard timeout. Its session stays resumable unless another policy blocks it.

The trade-off is deliberate: a legitimate slow tool is cancelled at the threshold. If losing that tool run is worse than losing the final report, leave `timeout-warn-threshold` off and use only the hard limits.

#### What the parent receives

A stopped child cannot report its own result, so the parent reports it:

```text
Sub-agent "scout" ran out of time, so the system stopped it after 15m. Its
agent file sets a limit of 15m for the whole run. A limit stop is not a failure.

Partial work from before it stopped. It is incomplete, so check it before you
trust it:

Mapped the auth flow. The session layer is untouched.

A sub-agent that used its whole limit once usually does it again. A resume gets
the same limit, so it can stop at the same point. It is usually better to
finish the work yourself, or to start a new sub-agent with a smaller task.

Session: /path/to/child.jsonl
Resume: subagent_resume with this sessionFile; the same time limit applies again.
```

After an `idle-timeout` stop, the first paragraph also says that messages the parent sent the child do not count as its output.

#### Resume after a stop

A resume is allowed by default. A time limit means that the child ran out of clock. It does not mean that the session is broken.

A resumed run gets the same limits as the first run. A child that loops stops again at the same point instead of running forever. This is why a resume is safe to allow.

Use the `subagent_resume` tool to continue the work. A plain `pi --session` run is not a tracked child, so that run has no limit.

Set `on-timeout: block-resume` when a second partial run is not safe. An example is an agent that writes to something outside the repository. Then `subagent_resume` refuses the session, and the result hides the session line from the model. You can still resume the session yourself from the `/subagents` overlay.

`parent-close-policy: continue` remains intentionally detached. If the parent exits, it no longer owns either timeout clock, so strict enforcement is no longer guaranteed for that surviving child.


### Report final context use to the parent

`report-context-usage` controls one line in the child result. The default value is `true`.

With the default value, the parent receives a result such as this:

```text
Sub-agent "scout" completed (3s).

Reviewed the authentication flow and found the files that require changes.

Session: /path/to/child.jsonl
Resume: subagent_resume with this sessionFile

Sub-agent context: 145K/200K tokens (72%) used at finish.
```

The last line shows the context use when the child finished. The parent can use this number before it resumes the child.

The time in the first line is how long the child ran, counted from its launch or its latest resume. A failure (`failed after 3s (exit 1)`), a cancellation, a time-limit stop and a help request name it too, and no setting removes it. Two messages have no time: the notice of an internal error while pi-subagents watched the child (`Sub-agent "scout" error: …`), and the report of an [LLM-as-a-verifier](#llm-as-a-verifier) run that a session picks up after a restart or reload.

Set the field to `false` to remove the last line:

```yaml
---
name: scout
report-context-usage: false
---
```

The parent then receives this result:

```text
Sub-agent "scout" completed (3s).

Reviewed the authentication flow and found the files that require changes.

Session: /path/to/child.jsonl
Resume: subagent_resume with this sessionFile
```

This field changes only the text that the parent receives. The TUI still shows the context use to the user.

The `subagent` tool does not offer `tools`, `skills`, `cwd`, or `background` to the model, so the agent file sets them. A launch that passes one of them anyway overrides the agent file, and `background: true` overrides the agent's `mode`. `model` and `thinking` are different: while you are in a parent Pi session, you can ask Pi to run a subagent with a specific model or thinking level for that one launch or resume. That works by default. If an agent file sets `allow-model-override: false`, Pi ignores those per-launch model choices and uses the model from the agent file, or the inherited Pi model if the file does not name one. Use that opt-out for agents whose quality, cost, or safety depends on a specific model.

Use `allowed-models` when an agent should have a small exact model menu:

```yaml
---
name: reviewer
model: zai/glm-5.1:high
allow-model-override: true
allowed-models: openai/gpt-5.5:low, nahcrof/glm-5.1:off, anthropic/claude-opus-4-8
---
```

`model` is the default and is always allowed. `allowed-models` lists the other models Pi may use for this agent, so you do not need to repeat `model`. The `:thinking` suffix is optional: `provider/model:low` allows only that thinking level, while `provider/model` allows the model with whatever thinking level Pi resolves. Entries name exact models: a model ID with a colon tag is a different model, so `ollama/qwen3` does not allow `ollama/qwen3:32b`. List `ollama/qwen3:32b` or `ollama/qwen3:32b:high` for the tagged model. If `allow-model-override: false`, Pi ignores launch-time and resume-time model choices as usual.

### Root-only blocks in context files

A context file such as the global `AGENTS.md` can hold text that only the session that receives the user's task needs, for example the order in which that session launches agents. Wrap that text in two marker lines:

```markdown
<!-- pi-subagents:root-only -->
## How this session delegates

...
<!-- /pi-subagents:root-only -->
```

Every child drops the two marker lines and the text between them from each context file that it loads, before its model sees the file. The root session keeps the text. Blocks can nest; the outermost pair decides. A block whose marker has no partner stays, and the child reports the file: as a warning in an interactive child, on standard error in a background child. The parent shows the standard error of a background child only when the child fails without a report, and a child with `parent-close-policy: continue` has no standard error, so this warning is usually not visible. When a block seems to stay in a child, check that each marker in the file has its partner.

Limits:

- The filter needs Pi 0.86 or later, where Pi renders the prompt from structured options. On older Pi the text stays.
- A child that starts from a copy of the parent's transcript keeps the parent's system message in that copy unchanged, so a provider that keeps earlier system messages still sends the block. Such a child is one with `session-mode: fork`, and one with `no-session: true` in any session mode but `standalone`.
- An `AGENTS.md` that another extension adds to a tool result is not a context file in this sense and stays as it is.

## LLM-as-a-verifier

This implements the [LLM-as-a-Verifier](https://github.com/llm-as-a-verifier/llm-as-a-verifier) technique ([paper](https://arxiv.org/abs/2607.05391), [Python library](https://pypi.org/project/llm-verifier/)): the agent runs several attempts at the task in parallel, and a second LLM picks the best one.

```yaml
---
description: Best-of-N implementation worker
model: zai/glm-5-turbo:high
llm-as-a-verifier: true
llm-as-a-verifier-candidates: 3
llm-as-a-verifier-model: deepseek/deepseek-v4-flash
llm-as-a-verifier-criteria: code-change
---
```

### What happens on a launch

1. Pi takes one [launch snapshot](#what-a-worktree-launch-does) of your checkout for the whole run: your current files as Git records them, including uncommitted and untracked files, but not ignored files. Your tree does not have to be clean. Each attempt gets its own [git worktree](https://git-scm.com/docs/git-worktree) from that snapshot, on the branch `verifier/<title>-<suffix>/attempt-<i>`. `<title>` is the launch title in lowercase words joined by `-`, at most 40 characters (`run` when the title has no ASCII letter or digit). `<suffix>` is the random last part of the run id (8 hex digits), so two runs with one title almost always get different branches. If a branch name is already taken, the launch fails and creates nothing. Example: the title "Login redirect fix" gives `verifier/login-redirect-fix-a1b2c3d4/attempt-2`. Git cannot make these branches when your repository has a branch named `verifier`. Runs started by an earlier version keep their `pi-subagents/vf/<run>/w<i>` branches. Each attempt also gets the [note](#the-worktree-note) of a worktree child. A worktree is a private copy of the repo. It separates the file changes of each attempt. It is not a sandbox: paths outside the repo, the network, and shared services stay shared. All attempts get the same task.
2. When the attempts finish, the verifier LLM reads what each attempt did. It scores the attempts against the criteria file. At least two attempts must give different results. If all attempts give the same result, or the verifier cannot tell them apart, the run fails. Nothing is applied to your tree.
3. You get one result: the report of the winning attempt, the [handoff block](#the-handoff) of the winner's branch, and a short footer. The footer names the winner's branch, the branches of the other attempts, which stay so you can inspect them, and the folders of the other attempts that stay. It also prints the run's artifacts folder. The footer does not name the winner's folder: what the cleanup did with it (`removed`, `kept` with a reason, or `rescued`) and its path are in `manifest.json` in that artifacts folder, under `result.attempts`. Nothing is staged or applied to your tree. To use the winner, run the integration command from the handoff, or let a subagent with `worktree: false` run it. A run without a winner gives its failure message, and its footer names every attempt branch; there is nothing to integrate.

A run continues if you close or reload the parent session: a detached supervisor owns it end-to-end. The report is delivered only to the session that launched the run, or an ancestor of it — whichever starts next — and waits on disk until then. To stop a run early, kill the child with `subagent_kill` from the launching session; other sessions are refused unless you confirm the cancel yourself in the `/subagents` overlay.

Every attempt that is proven stopped is captured on its branch, also a failed or cancelled one. An attempt that is not proven stopped gets no capture and keeps its folder. Only completed attempts with a capture go to the verifier. The attempt folders stay while the run is not final, also when its supervisor died, so a replacement supervisor and a verification retry can still use them. A run is final when the winner was handed back, when you cancelled the run (`subagent_kill` or the overlay), or when its failure cannot be retried. Then the supervisor removes each attempt folder by the [cleanup rules](#cleanup-and-the-leftover-sweep) of a worktree child. It never deletes an attempt branch. The `worktree` field changes nothing for these agents.

A run that halted on a verifier failure that can be retried (`verifier-failed`, `degenerate-scores`, `comparison-count`, or `cache`) is not final, so its folders stay. Its failure message names the retry call. No tool or command retries or cancels such a run: call `retryVerifiedRunVerification(<run dir>)` or `cancelVerifiedRun(<run dir>)` from `src/vf/run/client.ts`. A retry ranks the saved attempts again without running them. A cancel makes the run final and starts a supervisor that only removes the folders; no attempt and no verifier runs again.

A run started by an earlier version of pi-subagents (run-record version 2 or 3) finishes under the old rules while its old supervisor runs: the winner is staged in your tree, and the result looks as before. pi-subagents never starts a replacement supervisor or a verification retry for such a run, because either would run the new supervisor code on it. If an unfinished legacy run loses its old supervisor, this version cannot finish it. At session start, an attempted replacement of that supervisor is refused without registering a watcher. The refusal is shown as a warning notice once per session and run in the current Pi process, including across `/reload`. If that session's context has become stale, the notice is not counted as shown and is retried the next time that session starts. A new Pi process can show the notice again. A direct call to `retryVerifiedRunVerification` fails with the same kind of refusal. The refusal names what to clean by hand, for example:

```text
Cannot replace the supervisor: run vf-20261020-101500-1a2b3c4d has run-record version 3; it was created by an earlier pi-subagents version that staged the winner into the parent checkout, and this version never drives such a run. Clean up by hand in /home/me/project: remove the attempt worktree folders <folders> (`git worktree remove <folder>`), and delete the branches <branches> once nothing on them is needed.
```

The cleanup is your step: pi-subagents never does it for such a run. Remove each attempt folder that the message names with `git worktree remove <folder>`, and delete each branch that it names once nothing on it is needed.

The verifier makes many small API calls: a 3-attempt run with the `code-change` criteria makes about 72 calls. Budget accordingly.

The verifier runs in Python. On the first run, pi-subagents creates a private Python environment with the pinned [`llm-verifier`](https://pypi.org/project/llm-verifier/) library. It uses `uv` when it is installed, and `python3 -m venv` when not, so it needs network access to PyPI once. Later runs reuse the environment. It lives in `llm-verifier/` in the [cache folder](#where-pi-subagents-keeps-its-files). You can delete it, and the next run creates it again. To use an environment you prepared yourself, set `PI_SUBAGENT_LLM_VERIFIER_VENV` to its folder; it must hold `venv/` and `marker.json`.

### The verifier model

Without `llm-as-a-verifier-model`, pi-subagents loads the profile named `default`: `.pi/agents/verifiers/default.md` from a trusted project, or the same file under your global Pi directory. If neither file exists, the launch fails and the agent asks you what to use. The agent does not pick a model for you and does not edit your files.

You write one of two forms:

- **`llm-as-a-verifier-model: provider/model`** — pick the model directly. Example: `deepseek/deepseek-v4-flash`. Add `:high` for more reasoning, `:low` for less: `deepseek/deepseek-v4-flash:high`. The provider is the text before the first slash, so the model ID may hold its own slashes and colon tags: `vllm/Qwen/Qwen3-32B`, `ollama/qwen3:32b:high`. A trailing `:off`, `:low`, `:high`, or `:max` sets the reasoning; other Pi thinking levels such as `:medium` are rejected, and any other tag stays part of the model ID.
- **`llm-as-a-verifier-model: name`** — pick a profile file. Example: `fast` loads `.pi/agents/verifiers/fast.md` from your project, or the same file under your global Pi directory. A profile holds the same things you would write in the field, plus an env block for a server you run yourself (vLLM, llama.cpp):

```yaml
# .pi/agents/verifiers/lab.md
---
model: qwen3-32b
env: |
  OPENAI_BASE_URL=http://10.0.0.5:8000/v1
  OPENAI_API_KEY=whatever-the-lab-uses
---
```

Where the URL and key come from, in order:

1. The env block of the profile, if you used one.
2. The provider entry in your Pi config: `models.json`, then `models-store.json` (what Pi's `/login` wrote).
3. Your exported `DEEPSEEK_API_KEY` or `VERTEX_API_KEY` alone. The library then calls the official DeepSeek or Google Vertex endpoint.
4. Your exported `OPENAI_BASE_URL` (and `OPENAI_API_KEY` if the server needs one). This serves providers that Pi does not know, such as your own vLLM or llama.cpp server for example.

One rule holds everywhere: a provider named in the field always uses its own URL. A stray `OPENAI_BASE_URL` in your shell never redirects a deepseek or gemini choice. If nothing names a working URL, the launch fails with an error that says what to set.

#### Which backends work

The library speaks one format: the OpenAI Chat Completions API with `logprobs` (the [OpenAI `logprobs` field](https://platform.openai.com/docs/api-reference/chat/object)). The verifier reads these numbers to score attempts.

- Works: OpenAI, DeepSeek, Google Vertex (Gemini), and any self-hosted OpenAI-compatible server (vLLM, SGLang, llama.cpp).
- Does not work: Anthropic and other non-OpenAI formats (no library client), and most proxies and aggregators (they strip the logprobs field).

Before anything is paid for, Pi sends one small request to the backend you chose. If the backend does not return usable logprobs, the launch stops there. That one request is the only cost of a wrong pick.

### Criteria

`llm-as-a-verifier-criteria` sets what the verifier judges by. Three built-in templates ship with the extension: `generic` (the default), `code-change`, and `research`.

- **Your own file** — a bare name loads `.pi/agents/criteria/<name>.md` from your project, or the same file under your global Pi directory. A project file with a built-in name replaces that built-in.
- **Path** — a value with a `/` in it is a path, relative to the launch directory.

## Ambient awareness

Ambient awareness is the quiet note Pi gives the parent model about available agents.

The note is a section of the system prompt named `subagents`, which Pi wraps in `<subagents>` tags. The user does not see it in the chat. The LLM reads it before it decides whether to call `subagent`.

The note contains agents with `description` fields and describes each one by how its subagent behaves. Each entry has up to six lines after its name and description, and a line only when it has something to say:

```text
- `worker`: Implements one bounded code change end to end.
  behavior: later_message, hidden_process, fresh_chat_needs_full_brief, exits_automatically, own_worktree
  models: anthropic/claude-opus-5-5:medium (default) | openai/gpt-6.1-terra:xhigh
  can launch: researcher, reviewer (1 level deep, 2 at a time)
  llm-as-a-verifier: true (3 attempts)
  limits: timeout 1h, idle-timeout 30m, context-warn 30%, report-context-usage false
```

- `behavior` lists labels. `wait_here` or `later_message`: whether the tool call waits for the result. `visible_terminal` or `hidden_process`: whether a terminal opens. `fresh_chat_needs_full_brief` or `copy_of_this_chat`: whether the child starts clean, so the parent must write a self-contained task, or sees the parent transcript. `exits_automatically` or `human_or_agent_must_finish`: whether the child closes itself. These labels describe how this session will launch the agent, not only its `mode` and `auto-exit`: a session without a UI (a `pi -p` run, a background child) launches every agent as a background child, so its note says `hidden_process` and `exits_automatically` for all of them, and a session where every launch waits says `exits_automatically`. A session with a UI outside the Herdr app setup leaves interactive agents out of the note (see [Interactive children](#interactive-children)), so every agent it lists says `hidden_process`. `own_worktree`: the child edits its own [child worktree](#child-worktrees), and its changes reach the parent checkout only through the handoff; it appears for agents whose launches try a worktree and for `llm-as-a-verifier` agents, and states the agent's setting, not the folder's state: the launch result says when a launch fell back.
- `models` marks the default model with `(default)` and lists the accepted overrides; `any model ref` accepts any available model. `(default; no overrides)`, or no `models` line, means the agent ignores model and thinking overrides.
- `can launch` shows `spawning` (`any agent` for `spawning: true`), with `spawn-depth` as levels deep and `spawn-width` as how many at a time.
- `limits` shows `timeout`, `idle-timeout`, `context-warn` and `report-context-usage: false`.
- `messaging` says how messages with a child of this agent would differ from the usual case, in which the parent and the child can message each other and siblings cannot, for example `messaging: you cannot message it; it can message siblings launched from reviewer`. pi-subagents checks the [message rules](#message-rules) of both sides: the agent's `message-to`, `message-from` and `deny-tools: subagent_message`, the reading session's own rules, and, for siblings, the rules of each agent in the same note. So a rule that works like the default for the reader adds no line (`message-from: parent, root` read by the top-level session, or `message-from: -children`), and a rule that the reader's own rules already apply to every child adds none either. An `llm-as-a-verifier` agent reads `you cannot message it; it cannot message you`, since its attempts neither send nor receive messages, and never counts as a sibling. Members outside the parent, the child and its siblings are not covered, and neither are siblings launched from agents that the note leaves out (agents without a `description`). The line appears only when the session has the `subagent_message` tool.

The `<rules>` part after the entries explains only the labels and lines the entries use. What a stop by a limit means, and how a worktree child's changes reach the parent checkout, is said in the result that reports it (see [What the parent receives](#what-the-parent-receives) and [The handoff](#the-handoff)).

When the note lists two or more agents, its first line states once the label that most of them share for each of the four pairs (`Shared behavior: ...`). An entry's `behavior` line then names only the labels where it differs, and `own_worktree`. A note with one agent keeps all labels in the entry.

pi-subagents builds the note again from the agent definitions at the start of every run, and Pi compares it with the note the model already has. An unchanged note costs nothing and is never sent twice: not after `/reload`, a resume (`/resume`, `pi -c`, `subagent_resume`) or a compaction, which keeps the system prompt. A changed note (an agent added, removed or edited, or a tool its rules name turned on or off) applies from the next run, without a reload. Pi does not rewrite what the model already received. Models that accept system messages mid-conversation keep their cached prefix, which still holds the earlier note, and get one system message `Updated system prompt section "subagents":` with the new note: they see the earlier note followed by its replacement. Other models get the whole system prompt again with only the new note, one cache miss per change. When no agent has a description, the note is left out; models that accept system messages mid-conversation keep the earlier note, followed by `Removed system prompt section "subagents".` When agents have descriptions but none may be launched from this session, the note says `No agents can be launched in this session.`

An added agent needs no reload only when pi-subagents is loaded: in a session that started with no agent definition file at all, pi-subagents does not load (no `subagent` tool, no note), and the first definition takes effect after `/reload`.

When an agent definition fails to parse at the start of a run (a malformed field, for example), the model keeps the note it has, orchestrator mode keeps its prompt, and pi-subagents reports the error with the file once per distinct error, and once more after a `/reload` while the error is still there: a notice in the TUI, a warning on stderr otherwise. An agent folder that can no longer be reached reads as a folder without agents, and a definition file that cannot be read at `/reload` fails the load of pi-subagents, as at startup.

In [orchestrator mode](#orchestrator-mode), whose prompt replaces Pi's, the note is appended to the orchestrator prompt in the same `<subagents>` tags, and Pi sends that whole prompt with each request, so the model sees only the current note. Another extension that replaces the whole system prompt (a `systemPrompt` returned from `before_agent_start`) drops the note. A session saved by an earlier version keeps its old note as a hidden message, so the model sees that copy as well until a compaction summarizes it.

A child receives ambient awareness only when it may launch subagents of its own (`spawning`), in every session mode. Its note lists only the agents it may launch, and of those only the agents whose `visible-to` is `all` or names the child's agent, so an agent with `visible-to: root` never appears there. A fork does not keep the parent's note: the copied transcript carries the parent's system prompt without its `subagents` section, in every system message and compaction summary, and at the child's first run Pi adds the child's own note when the child may launch subagents. A hidden note message from an earlier version is left out of the copy too.

Agents without descriptions remain launchable, but they do not appear in ambient awareness.

## Launching and waiting

Async launch:

1. parent calls `subagent`
2. child starts
3. parent receives a “started” result
4. child result comes back later by steer

A result that arrives while the parent is idle starts a parent turn. A result that arrives while the parent works waits for the parent's next step. If you press Escape before that step, Pi's TUI drops every queued message; pi-subagents then records the result in the parent's transcript once, after the stopped run, without starting a new turn, and the model reads it with your next prompt.

Sync launch:

1. the agent has `async: false` in frontmatter
2. parent waits
3. tool result contains the child result

#### Several children in one call

One `subagent` call can launch several children with `children`, a list where each item has its own `name` and `title`. All of them start before the parent waits for any.

`agent`, `model` and `thinking` at the top level of such a call apply to every item that does not set its own, so three children of one agent name the agent once.

A `task` at the top level of such a call is the shared task: every child gets it. An item's own `task` is optional and is added after the shared one, separated by a blank line. So the same brief for three models is written once, and a brief with a different focus per child is the shared brief plus one short line per item:

```json
{
  "agent": "reviewer",
  "task": "Review the retry policy in src/webhook.ts for double charges.",
  "children": [
    { "name": "retry-reviewer-one", "title": "Retry delay review", "task": "Look only at the delay values." },
    { "name": "retry-reviewer-two", "title": "Retry audit log review", "task": "Look only at the audit log." }
  ]
}
```

- An item whose own task is the shared task, or starts with it on lines of its own, gets it once, not twice. Task text is otherwise passed on unchanged.
- An item with no agent of its own and none at the top level fails the call before anything starts: `Error: child "<name>" has no agent. Give it one, or set agent once at the top level.`
- An item with no task of its own and no shared task fails the call before anything starts: `Error: child "<name>" has no task. Give it a task, or put a shared task at the top level.`
- `name` or `title` at the top level of a call with `children` fails the call before anything starts, because they would name a child that never starts: `Error: with children[], the top level takes only what every child shares (task, agent, model, thinking). Move <fields> into a children item.`
- Children that need unrelated tasks go in separate `subagent` calls of the same message. By default Pi runs the calls of one message side by side; when Pi is set to run tools one after another, or a tool in that message declares that it must run alone, a child that makes the parent wait finishes before the next call starts.

#### Mixed sync and async batches

When one tool-call batch contains at least one sync/blocking subagent, the whole batch becomes a barrier. Pi still launches every child with its own frontmatter, so an `async: true` child keeps async launch metadata for resume, but the parent waits until every child in that batch completes and receives all results as tool results.

```
subagent(sync), subagent(async), subagent(async) → all launch
→ parent waits until all three finish
→ returns all three completed results
```

Pure async batches stay detached: the parent receives started results and child results arrive later by steer.

Only `subagent` and `subagent_resume` launches participate in this wait barrier. Other tools, such as `read`, `bash`, or custom tools, never make an async launch sync. When all launches are async, the parent can process the other tool results and continue its work while the children run. Do not work on the same files or repeat delegated work.

After a pure async launch, the parent should get out of the way unless it has separate work. If the parent keeps solving the delegated task, you paid for two agents to race each other.

By default, a successful async launch ends the parent turn when the batch contains only `subagent` and `subagent_resume` calls. If the batch also contains other tools, the parent turn continues instead. The children keep running. Their results come back later.

A `pi -p` or `--mode json` parent has a durable turn: it launches its children without waiting, like an interactive parent, and its run stays open until they report. When its model ends a turn while a child it launched still runs, the run does not end: it waits until a child's report, help request or message arrives, and then continues with it. Once no child that reports to it is left, the run ends, and the `pi -p` process exits. Meanwhile the parent can message its children (`subagent_message`), observe them (`subagent_status`), and hear their messages and questions while they run. Every `mode: background` child is a `pi -p` process, so a background child with `spawning` talks with its own children the same way; its roster shows `later_message` for async agents. Explicit sync launches (`async: false`) and mixed batches keep their barrier. `llm-as-a-verifier` launches still wait in the tool call. SIGTERM or SIGHUP ends a waiting `pi -p` parent at once, and its children's `parent-close-policy` applies as at any other parent exit. The run stays open only after a turn that completed normally: when the parent's own model request fails and Pi's retries do not recover it, the run ends with that error before the children report, the `pi -p` process exits, and the children's `parent-close-policy` applies at once (`terminate`, the default, stops them; `continue` leaves them running).

A parent without a durable turn cannot receive a later steer, so it waits for every launch instead: `--mode rpc`, any session without a UI that is not a print mode, and `pi -p` or `--mode json` with `PI_SUBAGENT_DISABLE_DURABLE_TURN=1`. Such a parent receives its children's reports as tool results, its roster shows `wait_here` for every agent, and the turn continues. The stop above applies only to parents that can receive the later report. A `subagent_resume` from such a parent waits the same way.

```bash
PI_SUBAGENT_DISABLE_DURABLE_TURN=1 pi -p "..."
```

That restores the waiting launches of `pi -p` and `--mode json` parents. The variable is inherited, so it applies to the whole subagent tree.

```bash
PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN=1 pi
```

That only removes the runtime stop. The parent still owns only work it did not delegate.

## Session modes

A child session has two questions:

- should Pi attach it to the parent session tree?
- should the child model see the parent transcript?

`lineage-only` attaches the child to the tree and starts the model clean. This is the default. You keep lineage, resume paths, and artifact attribution without copying the whole parent chat.

`standalone` starts clean and skips the parent link. Use it for unrelated work.

`fork` attaches the child to the tree and copies parent context. Use it when the child needs decisions, files, or prior results already in the parent transcript.

The `context` labels from ambient awareness (`fresh_chat_needs_full_brief` and `copy_of_this_chat`) describe model memory. They do not describe where Pi stores the child in the session tree. A `lineage-only` child is still a child of the parent session even though its model starts clean.

For nested launches, `parent` means the session that launched the child:

```text
top-level session
└── child session
    └── grandchild session
```

Every child, in every session mode, gets the same role note as a `subagent_role` section of its system prompt:

```text
You are a subagent. Your parent, an LLM agent session acting for the user, wrote your task. Your final assistant message is your result, so make it complete on its own. Where your instructions tell you to ask the user, ask your parent instead.
```

The note names no tool, because children get different tools. A child that can message its parent learns it from the `subagent_message` tool, which carries its own rules.

### Forked sessions

A fork copies the entire parent session into a new child run. The child inherits all user messages, assistant responses, tool calls, and tool results from the parent transcript.

When the parent model has a larger context window than the child model, the inherited history may exceed what the child can fit. Pi handles this automatically — the child's native compaction trims inherited messages at LLM call time using the child model's actual context window and tokenizer. No manual budget configuration is needed.

A fork also gets a handoff marker. Pi appends a short system-prompt note, then writes a hidden custom message with a `<subagent-boundary>` tag at the end of the copied transcript. The tag says: the old messages are background, and the next user message is the child task.

That marker prevents a common failure. A child can read the parent's old role, old tools, or old task and start acting like the parent. The marker tells it where the fork begins.

The marker also steers the model. If you want a raw fork with no marker and no boundary instruction, set:

```bash
PI_SUBAGENT_DISABLE_CHILD_CONTEXT_BOUNDARY=1
```

### `no-session: true`

`no-session: true` gives the child a temporary session file and deletes it after completion. Its message inbox goes with it: the child removes the inbox when its process quits, and the parent removes whatever is left when it deletes the session file, so unread messages do not stay on disk. While the parent's process runs, the parent deletes these files when the child ends, also after it stopped watching a background child at its own session end (`parent-close-policy: continue`). A child whose parent's process has exited deletes them itself when its own process quits, in a pane or in the background. Two cases keep them: a child killed with SIGKILL, which runs no exit handler, and an interactive `continue` child that ends while its parent's process still runs after the parent left the session (for example with `/new`); delete those by hand. Known limit: when the parent's process dies while the child checks at its exit whether that process still runs, neither removes them, and the session file and inbox stay too. A message to such a child after it ended is refused: it cannot be resumed, so the refusal says to launch a new subagent with the message in its task.

For `fork`, Pi seeds that temporary file with the parent session content. For `lineage-only`, Pi also gives the child inherited context because there is no persistent child file where it can store lineage metadata.

Use `no-session: true` for disposable children. Do not use it when you need resume (also to answer a child's question), or durable child history.


## Child lifecycle

A child can finish in three ways: its run settles under `auto-exit`, it calls `subagent_done`, or it asks its parent a question that ends its run as "needs input".

### `auto-exit`

Use `auto-exit: true` for autonomous agents. The child exits after a normal assistant completion once Pi has finished all automatic continuations and the run settles. It publishes its successful outcome at that boundary, not at the end of an intermediate turn. While its own children or its [background jobs](#long-commands-while-a-child-can-ask-exec_command) still run, a normal completion does not close it: their reports start its next turn, and the first normal completion after the last of them closes the child. A report that comes in while the child writes the reply that ends a turn counts the same way: the child answers it before it closes, and its caller does not take the earlier reply for the child's final answer.

Once the operator interrupts (Escape) or sends input to the child, auto-exit is permanently disabled for that session — the child warns the operator and stays open. Run `/auto-exit` inside the child to re-arm it: the next normal assistant completion closes the child again. Background children never receive operator input and are unaffected.

### `subagent_done`

Background children with `auto-exit: false` get a `subagent_done` tool. The child writes its final assistant message, calls `subagent_done`, and Pi returns that final message to the parent.

Pi hides `subagent_done` for `auto-exit: true` agents and for every interactive child. The operator closes an interactive child with `auto-exit: false`.

### Asking the parent a question

A child that cannot finish without its parent's answer calls `subagent_message` with `kind: "question"` and `to: "parent"` (its parent's id, its tree path, or `root` when the parent is the top-level session, name the same member). A question goes only from a child to its own parent, also when that parent has ended: the tool refuses it from the top-level session and to any other member, and suggests `request` instead. A child has at most one open question; a second question is refused and the refusal names the open one. A refused question changes nothing else: the run goes on.

The child's runtime chooses one of two paths from the parent's state; a third case follows from the parent's receipt:

- Ask and end: the parent cannot answer while the child runs. This is the case when the parent runs in print mode (`pi -p`) without the durable turn (`PI_SUBAGENT_DISABLE_DURABLE_TURN=1`) or does not run this child in its process, when it waits for this child's result (a synchronous launch or resume, or a mixed batch), and when no running process holds the parent's session. The child reads that from the parent's member record in the tree directory: a record that runs in a live process is present, and the top-level session is also present while a live process owns its messages (for example a second process that took the session over). A parent that exited (for example under `parent-close-policy: continue`) or crashed is not. Only when the tree directory has no record of the parent does the child check the process id of the session that launched or resumed it (`PI_SUBAGENT_PARENT_PID`). The same check runs every 2 seconds while the child waits for the answer (see [Waiting for the answer](#waiting-for-the-answer)). The run ends at once, with the question as its outcome: the tool result tells the model to stop, and the process exits 750 ms later, also when other tools in the same batch still run. A child that started [background jobs](#long-commands-while-a-child-can-ask-exec_command) stops them first, as its session's end would (SIGTERM, then SIGKILL 2 seconds later), and exits once they are stopped. The same exit ends a run at the reply deadline and when the parent goes away (see [Waiting for the answer](#waiting-for-the-answer)). The question is not sent as a message, so the parent reads it once, with the child's result.
- Live: the parent can answer while the child runs (it is idle or working, and does not wait for this child). The question goes to the parent's inbox and wakes an idle interactive parent like a `request`; nothing counts questions, so a long back-and-forth stays on messages. The tool returns the receipt and the message id, and the child keeps working on what does not need the answer. When the receipt names a running tool (`Accepted by parent (running bash for 3m 12s)`), the result adds that the parent reads the question only when that tool batch finishes (see [Long commands while a child can ask](#long-commands-while-a-child-can-ask-exec_command)). The answer comes as a message with `reply_to` set to that id; the question counts as answered when the child's runtime shows that reply. In an idle interactive child the answer starts the next turn also as a `note` (it is delivered as a `request`), so a child that ended its turn with the question open goes on when it arrives, also after an operator typed into it and also when it arrives during a `/reload`. After Escape stopped a run or the wait for the answer, no message starts a turn, whatever its kind, until someone types in the child's pane; the receipt of an answer then says `recorded without a turn: the session was stopped with Escape, so this answer to m-… starts no turn; it goes on when someone types in its pane`. A `note` from the parent that does not reply to the open question gets the receipt `idle; this note does not answer question m-… and starts no turn: reply with reply_to m-…, or send a request`. When the parent gives no receipt within about 2 seconds (for example while it compacts its context), the question stays open on the live path.
- Dropped: the parent's runtime drops the question for a rule, a size limit or as a duplicate. Nothing stays open: the tool result is the `Dropped by parent: …` receipt, and the run goes on. Volume never drops a question; a full delivery window lets a child's question pass (see [Limits](#limits)).

A question that is still open when the run ends normally (the model ends its turn, or calls `subagent_done`) makes the run end with the question instead of a completion. An interactive child without `auto-exit` has no such end at the end of a turn: its session stays open and waits for the answer (see [Waiting for the answer](#waiting-for-the-answer)), and when the operator closes its pane with the question still open, the question is the outcome, "needs input".

#### Waiting for the answer

A child on the live path can wait for the answer instead of ending its run. The tool result of the question tells the model how:

- A background (`pi -p`) child calls `subagent_wait_answer` (no arguments) when it cannot go on without the answer. The call returns when the answer arrives, and the answer follows as a message. When the answer was shown just before the call (a fast parent), the call returns at once and says so; it does this once, and a later call without an open question is refused. It also returns when a message that is not a `note` arrives, as a `request` wakes an idle session: a `request` from any member whose message the child's rules accept, or a `question` from the child's own child. That message follows as a message, the question stays open with its reply deadline, and the model calls `subagent_wait_answer` again when it still needs the answer; a child that ends its run with the question open still ends as "needs input". A `note` waits for the wait to end, like any message behind a running tool call. With Pi's default `steeringMode` (one queued message per model request), a waking message that is still queued when the model calls the tool again returns that call at once, so the next request holds it. Both the answer and a waking message pass a full delivery window (see [Limits](#limits)). A model may call it in the same batch as the question. A wait that starts in the request after the child's last inbox read (see [Messaging a running child](#messaging-a-running-child)) reads the inbox again, so a question asked that late still gets its answer. When the parent then drops the question for a reason that leaves it correctable (a duplicate, a rule, a size limit), the wait returns at once with `Your question m-… was not delivered, so no answer will come`, and the question's own tool result says why. When the question takes the ask-and-end path instead (a decline), the wait returns at once with `Your question m-… is no longer open` and the run ends as "needs input". A question that got no receipt within the send's 2 seconds (`Queued for parent`) is decided by its late receipt: the child's runtime reads it while the question stays queued, whether the child waits in `subagent_wait_answer`, keeps working, or holds its interactive pane open, and a drop or decline then ends the question as it would have at the send. The child gets the tool when it can ask its parent: its `message-to` reaches the parent, and `deny-tools` removes neither `subagent_message` nor `subagent_wait_answer`. The agent list gives a parent the back-and-forth advice only for agents whose children can ask, and names the background agents whose children cannot.
- An interactive `auto-exit` child ends its turn. Its pane stays open while the question is open, as it does while its own children run, and the footer shows `Waiting for your parent's answer to m-… until HH:MM:SS`. The wait is the same while its own children still run: it declares the wait to the parent's idle clock at every end of a turn, also a turn that ends by launching another child, and when the reply deadline has passed, the run ends as needs input even though they still run. The answer starts its next turn, whatever its `kind`, and the child goes on; its next normal end closes it. When a late receipt says the parent dropped the queued question for a correctable reason, nothing is left to wait for: the hold ends and the run ends as at a normal end. A `/reload` of the waiting child keeps the wait and its deadline.
- An interactive child without `auto-exit` ends its turn and waits the same way: the footer, the wait declared to the parent's idle clock, the parent-presence checks and the reply deadline are those of an `auto-exit` child, and the answer starts its next turn. Its pane stays open in every case. At the reply deadline, or when its parent goes away, only the wait ends: the footer clears, the declared wait ends, and the model is told, without a new turn, that no answer came. No outcome is written then, because the parent closes a child's pane as soon as the child records an outcome. The question stays open: an answer that still arrives counts as the answer and starts the next turn, and when the operator closes the pane with the question open, the question is the outcome, "needs input". After Escape, the deadline or the parent's absence the child does not wait again for the same question, also after a `/reload`, and the model is told about the deadline or the parent's absence once.

The wait is bounded by the reply deadline: `reply-deadline` in the agent file, 600 seconds by default, counted from when the child asked. A resume keeps the launch's value. At the deadline the run ends as "needs input" with the question (and the last report), exactly as an open question at a normal end does, never as a timeout (an interactive child without `auto-exit` only stops waiting, see above). A `timeout` that comes first still stops the child, and the result is a time-limit failure. Time in the wait is not silence for `idle-timeout`: a child with an idle limit declares the wait to its parent (see [Stop a runaway child with time limits](#stop-a-runaway-child-with-time-limits)), and the parent counts the wait as progress up to the reply deadline. So a child with `idle-timeout: 180` waits out the default 600-second deadline and ends as "needs input". When the wait ends, the idle clock runs again from that moment, and a child that still waits after its deadline counts as silent from the deadline on. A child that asked but keeps working does not wait, so its idle clock runs as usual.

The wait also ends when the parent goes away. While a child waits, in `subagent_wait_answer` or holding its pane, it checks its parent's presence every 2 seconds with the evidence described under [Asking the parent a question](#asking-the-parent-a-question): the parent's member record, the owner of the top-level session, or the launching process. Two checks in a row that find no running process end the run as "needs input" with the question, as the deadline does, so whoever resumes the child gets the question (an interactive child without `auto-exit` only stops waiting). A `/reload` of the parent keeps its process, and a second process that owns the parent's session counts as present, so neither ends the wait. A crashed parent that is resumed later can find the child already ended: the resumed session reads the "needs input" result and resumes the child with the answer. Two traces of a killed (not exited) parent remain: a background child can exit with code 1 when Pi writes its final output into the dead parent's pipe, and an interactive child's pane stays open after its Pi process has exited, because only a live parent closes a child's pane. The recorded outcome is not affected; close the pane by hand.

Stopping the wait:

- SIGTERM to a background child during the wait (a `subagent_kill`, the parent's shutdown policy, or a time limit) ends the process at once. A stopped wait records no "needs input"; the parent's own facts decide the outcome.
- In an interactive child, Escape or typed input during the wait is an operator takeover: the wait ends and the deadline no longer ends the run. Escape also stops the session's mail, as Escape on a run does: no message starts a turn, the answer included, until someone types in the pane or runs `/auto-exit`, and the receipt says so. After typed input the answer starts a turn as usual. `/auto-exit` re-arms the normal-end rules: at the next normal end, the child waits again while the deadline has not passed, and ends as "needs input" when it has.

Late and repeated replies:

- A reply to a question whose run already ended without the answer (the deadline passed, or the run ended as "needs input" at a normal end) arrives as an ordinary message. Its header line says `Late reply: your question m-… no longer waits for it`. This also holds in a resumed run, which starts with no open question.
- A second, different reply to a question that was already answered is shown with `Your question m-… was already answered by an earlier message`; it is not a second answer. An identical reply within 10 seconds is dropped as a duplicate.

No wait cycle: a parent in a sync wait for the child declines its question, so the question takes the ask-and-end path and there is nothing to wait for (`subagent_wait_answer` refuses a call without an open question). In the other order, the parent's wait refuses a running child whose question the parent was shown and has not answered. This can happen in a batch with a synchronous launch: the parent starts to wait for its children only after the whole batch launched, so an earlier child can ask first. The tool result for that child is then the refusal, which tells the parent to answer with `subagent_message` (`reply_to` the question's id). Only a reply the child's receiver accepted answers the question: while the reply is still queued, and after the receiver dropped it, the wait refuses and says which of the two applies.

Both paths end in the same outcome, "needs input" in [ADR 0006](docs/adr/0006-tree-members-message-through-file-inboxes.md). The parent shows it as a help request: `Sub-agent "scout" needs help (2m 10s).` for an async child, and `Sub-agent "scout" requested help and exited after 2m 10s.` for a child it waited for. The result carries the question (when an open question decided the outcome at the end of the run, also the child's last report), the worktree handoff note of a [worktree child](#the-handoff), and the session file. To answer, resume the child with `subagent_resume` and put the answer in its task; the resumed run starts with no open question. A `no-session` child cannot be resumed, so its question can only be answered with a new launch.

One outcome wins per run:

- A cancel (`subagent_kill`, or the parent's shutdown policy) wins over "needs input".
- "Needs input" recorded before the run stopped wins over a time-limit kill and a crash. A question that was only open on the live path is not checked when a time limit, a cancel or a crash stops the run, so a time-limit kill is never reported as "needs input". That holds also when the time limit closes a pane the operator holds: the question that pane's shutdown writes then comes after the kill and does not change the outcome.
- "Needs input" recorded before the soft threshold skips the [timeout wrap-up](#reserve-time-for-a-final-report) run. The wrap-up run has no `subagent_message` tool, so it cannot ask, and it ends with its report.
- While the operator holds an interactive child (after Escape or typed input, or an interactive child without `auto-exit`), an ask-and-end question keeps the session open and writes no outcome yet, because the parent closes a child's pane as soon as the child records one; an open question is not checked when a turn ends, and the child does not wait for an ask-and-end question (no footer, no declared wait, no deadline notice), because its parent never read it. When the operator closes the pane, that question, or a live question still open then, is the outcome, "needs input"; when a time limit closes it, the time limit is (previous bullets). `/auto-exit` re-arms both: it writes a kept ask-and-end question as the outcome and closes the child.

Without the `subagent_message` tool (`PI_SUBAGENT_DISABLE_MESSAGING=1`, `deny-tools: subagent_message`, or `message-to: none`) a child cannot ask. A child that needs input then ends with its report, and the parent receives an ordinary completion.

#### Long commands while a child can ask: `exec_command`

A parent reads a child's message only after its whole tool batch returns: Pi delivers a steer at the next tool boundary, and nothing in pi-subagents interrupts a running tool call. A `bash` or `codemode` call that runs for minutes delays the answer to a child's question by that long, while the child waits in `subagent_wait_answer` or ends as "needs input" at its reply deadline. [ADR 0007](docs/adr/0007-parents-run-long-commands-as-background-jobs.md) records the decision below, and [ADR 0008](docs/adr/0008-background-jobs-start-as-the-sessions-bash-call.md) how a job obeys the session's bash rules.

The tool is for commands the session must not block on. Its summary and description open with what a start does, because Codex's main shell tool has the same name and waits for output: the call returns at once without waiting for the command or its output, the exit status and the end of the log arrive later by themselves as a message (so the model keeps working or ends its turn, and neither polls nor sleeps), and a command whose output is needed now runs with `bash`. Then they name the uses: a command that may run over a minute while another agent can message the session (a subagent it launched that still runs, or its parent when it is a subagent) or while the model does other independent work; a command the model acts on while it runs (one that waits for its input in a GUI, or a server or watcher it probes); and a wake-up when another process ends. Otherwise the model runs the command with plain `bash` and waits, even for minutes: a job it only waits for adds a turn. The description also says that the exit message arrives by itself, so `status` is for a job that seems stuck. A result's text repeats neither the command the model just wrote nor the rest of this guidance, and gives each fact once; the start result alone keeps one sentence, that the exit message arrives by itself, because without it a live model (gpt-6-luna) polled `status` every few seconds until the job ended. A codemode script receives the structured result of a start, not its text, so there the model reads this only in the description. The text gives all of this as a hint, not as a limit of the tool, so a model does not refuse an explicit request for a job.

A parent keeps its tool calls short with `exec_command({ action, title, command, id, timeout, tail })`:

- `action: "start"` takes a `title` and a `command`. The title is required: what runs and what it is for, in 3-8 words of sentence case, not an instruction (`Login server for the browser tests`); the operator and any agent that observes the session see it. A start without one is refused like one without a command (`Refused: action start needs a title.`), and so is a title that has a line break, a tab or another control character anywhere, also at either end (`Refused: a title has no line break, tab or other control character.`), a direction mark, a direction override or a line separator (U+061C, U+200E, U+200F, U+202A-U+202E, U+2066-U+2069, U+2028, U+2029: `Refused: a title has no direction mark, direction override or line separator.`), a lone UTF-16 surrogate, no letter or decimal digit (Unicode letters and decimal digits count; `½` alone does not), more than 80 characters (`Refused: a title is too long: 81 characters, at most 80.`) or more than 320 UTF-16 units (`Refused: a title is too long: 880 UTF-16 units, at most 320.`); nothing runs then. Spaces around the title are dropped; right-to-left letters and emoji are kept. The start result does not repeat the title. The start runs `command` as this session's own `bash` call: `exec_command` calls the session's `bash` through `ctx.executeTool`, so the session's `tool_call` handlers (a permission gate) see a `bash` call and can block it (the start then fails with `Not started: <the handler's reason>` and nothing runs), and a session without a callable `bash` (turned off, or denied) refuses the start. When the session's `bash` is Pi's built-in one, pi-subagents has re-registered it from Pi's own definition and the session's shell settings (every other call behaves as the built-in), and that `bash` call starts the job the way it would run the command itself: the shell Pi's `bash` uses (the `shellPath` setting, else `/bin/bash`, else `bash` from PATH, else `sh`) with `-c`, the `shellCommandPrefix` setting before the command, and the environment Pi's `bash` gives (Pi's `bin` folder on PATH, `PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_PROVIDER`, `PI_MODEL`, `PI_REASONING_LEVEL`), in the session's working directory; the job's title rows, exit message, status and crash record show the command as written, without the prefix. The job runs detached in its own process group, with its output in a log file in the system's temp folder: `<temp>/pi-jobs-<uid>/<session folder>/<job id>-<16 random hex digits>.log`, where `<temp>` is Node's `os.tmpdir()` (macOS: the per-user `$TMPDIR`; Linux: usually the shared `/tmp`, often in RAM) and `<session folder>` is the first 8 characters of the top-level session's id, `-` and 6 random hex digits (`/tmp/pi-jobs-1000/01a22dc9-5e1f0a/j-b936-3c9f0e7a1b2d4c68.log`), so neither a folder name nor a log name is ever reused. A session folder is made under a `.creating-<pid>-` name with its creator's holder file inside (below) and renamed into place, so no folder appears half made. A subagent's logs go in a subfolder of its top-level session's folder, named after the subagent's session file (`/tmp/pi-jobs-1000/01a22dc9-5e1f0a/<session file name>/j-3f2a-<16 hex digits>.log`), so its parent can tell the child's own logs from any other and can still read them after the child ended; the launch passes that folder in `PI_SUBAGENT_JOB_LOG_DIR` (launch, resume and timeout wrap-up). When the parent could not make its folder, the launch passes the reason in `PI_SUBAGENT_JOB_LOG_ERROR` instead, and the child's job start fails with it (`the parent session could not prepare the job log folder for this subagent: …`) rather than pick another place. A subagent that outlives its top-level session (`parent-close-policy: continue`) and finds that session's folder gone keeps its later logs in a session folder of its own, deleted when it ends; a job start that finds the folder gone between its choice and the log's creation takes that own folder instead of failing, and the subagents such a subagent launches get its own folder, never the removed one. Since `/tmp` is shared, pi-subagents creates `pi-jobs-<uid>` and each folder in it with mode 0700 and without following a link, and checks that it is a real folder of the current user that no other user can open (a child checks the root and the top-level folder itself, without following a link, before it writes; a parent's read of a child's log refuses a root that is a link; a link above the root, such as macOS's `/var`, is followed); otherwise the start fails and names the path and the problem (`the job log root /tmp/pi-jobs-1000 belongs to user 1001, not to this user (1000); remove it`), and nothing falls back to another place. `PI_JOB_LOG_TEMP_ROOT` replaces `<temp>/pi-jobs-<uid>` (the same checks apply), which the test suite uses. The call returns at once with the job id, the process id and the log path, and the sentence above (`Started job j-3f2a (pid 4242). Log: <path>. Its exit status and log tail arrive as a message by themselves: keep working, or end your turn.`), plus a warning when the crash record (below) could not be written. `timeout` (whole seconds) stops the job at the limit. When the command ends, its exit status, its title and its command (which tell several jobs apart) and the last 20 lines of its log arrive as a message (`Background job j-3f2a (Unit tests) exited 0 after 2m 10s: npm test. Whole log:` and the lines), the way a child's result does; the message names the log path only when the log has more than it shows (`Last 20 lines of <path>:`, or `No complete line in the last 64 KiB of <path>.` when the log's last 64 KiB hold no line break), since the start result may have been compacted away by then. A log that cannot be read when the job ends does not hold the message back: it says `Its log <path> could not be read: <reason>.` instead of the lines, and its box shows that warning (and a failed write to the log, for a moved command) rather than an empty log; a log that is gone by then shows `its log is gone` the same way, never `no output`. The log lines the model reads (in the exit message, a status's text and `log_tail`) are shown as a terminal would show them: without colors and cursor moves, and a carriage return keeps the text after it, so a progress bar reads as its last state; the log file keeps the raw output. The message starts a turn when the session is idle, waits for the next tool boundary when the session works, and when it arrives while Escape stops a run it is recorded without a turn, once the run has stopped. A job keeps running through an Escape, and its message after that wakes the idle session like a child's result.
- `action: "status"` with `id` names the job with its title and shows its state (`Job j-3f2a (Unit tests) running for 2m 10s.`; the states read `running for 2m 10s` (`running for 2m 10s of its 30m limit` with a `timeout`), `exited 0 after 2m 10s`, `ended by SIGTERM after …`, `stopped after …`, `timed out at its 1m limit`, `failed to start: …`) and the last `tail` lines of its log (20 by default, at most 200; the excerpt reads the log's last 64 KiB), headed `Whole log:` or, when the log has more, `Last <n> lines of the log:` with the count of lines shown; an empty log reads `The log is empty.`, and a log whose last 64 KiB hold no line break reads `No complete line in the last 64 KiB of the log.`. It repeats neither the command, which the model wrote, nor the log path, which the start gave. Without `id` it lists every job of the session, one entry per job with its title, state and command (`j-3f2a (Unit tests) exited 0 after 2m 10s: npm test`; a command of several lines keeps them). A job without a title (none is started without one now) is named by its id alone. An unknown id in a status or stop reports up to 20 of this session's jobs, running first and then most recently ended, and counts any omitted jobs; when there are none it says so.
- `action: "stop"` sends SIGTERM to the job's process group and, when the group is still there 2 seconds later, SIGKILL (`Stopping job j-3f2a: SIGTERM now, SIGKILL after 2 s. No exit message will wake you unless the stop fails.`). The job ends once its group is seen stopped, or after the stop's half-second verdict past the SIGKILL. Its exit message says the job was stopped and is recorded without starting a turn, as the operator's *Don't wake* is (the operator still sees the exit box; a `pi -p` session ends its run when the job has ended): the agent asked for the stop and already knows. It wakes the agent as any exit message does when the group was not seen stopped, and when the agent's stop did not win: a time limit or the operator was already stopping the job, or the shell had already exited (the stop then ends what it left running, and the shell's own exit is the message). A `stop` from a codemode script counts as the agent's own. A stop of an ended job without leftovers stops nothing (`Job j-3f2a exited 0 after 12s; nothing to stop.`).
- The operator can stop a running job of this session from the [`/jobs` overlay](#the-jobs-overlay) with a note and a wake choice. Its exit message then says who stopped it and carries the note: `Background job j-3f2a (PHP dev server) was stopped by the operator after 12m 4s: php -S 127.0.0.1:8080. Operator's note: "port clash with staging". Do not restart it unless asked.`, then the log excerpt as usual. With *Wake the agent* (the default) it is delivered like any exit message and starts a turn; with *Don't wake* Pi stores it without a turn and the agent reads it at its next turn. Only the stop that wins sets the reason and the wake choice: a job the agent or its time limit is already stopping is shown as `stopping…`, and an operator's stop then changes nothing. When the shell had already exited and its group was still being read, the shell's real exit stays the first message (`exited 0 after 41s`, with the operator's note and no advice to stop again), and stopping what it left running is a second event: `Background job j-3f2a (PHP dev server): the operator asked to stop the 2 processes it left running (pids 4250, 4251): SIGTERM sent, SIGKILL after 2 s.`, its chat box reading `stopped by you: 2 processes it left running` in red (`not stopped: …` when `ps` could not confirm the group, `nothing to stop: … had already ended` when they were gone, both with a neutral `·` and background), without the command row and the log the first box shows; both follow the wake choice. A failure to report it is written to stderr. In the chat the exit box reads `stopped by you after 12m 4s`. A job started by an earlier build of pi-subagents and kept across `/reload` is stopped as a plain stop: its sheet has no note and no wake choice, since its exit reporter cannot honor them.
- Leftovers: a job ends when its shell exits. When the shell exits by itself, pi-subagents looks at the job's process group once (one `ps`) and the exit message names the processes the command left running there, with their pids: `1 process it started still runs in its group (pid 4242); stopping this job ends it.` A `status` of that job looks again. `stop` of an ended job then sends SIGTERM and SIGKILL to the group (its result says that no exit message follows), but only while one of the named processes is still there: a process group id is a number the kernel reuses once the group is gone, and pi-subagents never signals a group it cannot prove is the job's. When `ps` cannot read the group, the message says so and nothing is signaled. A `stop` that arrives while the group is still being read waits for that and then stops the named processes the same way. A group that still holds processes but none of the named ones (a leftover that started a successor and ended) is reported as unconfirmed from then on and never signaled. A process that left the group (`setsid`) is not seen. The session's end stops running jobs, not the leftovers of ended ones: they are the command's own; a job's crash record (below) stays while a leftover lives, so the next session start names it.
- The log is cut at 64 MiB: when a job's log passes that size, it is truncated in place and a marker line (`[pi-subagents] log cut at 64 MiB: earlier output was dropped (cut 1)`) starts it again; the job keeps running and the exit message and a status say `cut 3 times at 64 MiB`. The size is checked every 100 ms while the job's process group exists (also for a writer the command left behind) until the session ends, so the log can pass the limit by what the command writes within that interval, and a command that finishes before the next check keeps its whole log. A program that reopens `/dev/stdout` by path on Linux keeps its own offset: its cut log holds a hole, which takes no disk space.

- A `bash` that another extension replaced (a sandbox, a remote shell) runs the command itself: the start returns the job id without a process id, `status` shows the `bash` call's latest output, `stop` aborts the call, and the session's end aborts it and waits up to 2.5 seconds for it to end. Such a job has no crash record, no leftover report and no log cap, and a block or a quick failure shows in its exit message, which follows the start.
- Every result also carries a structured value for codemode scripts (an output schema): `action`, and where they apply `id`, `title` (a start, a status and a stop of one job, and each entry of `jobs`), `state`, `exit_code`, `pid`, `log_path`, `elapsed_seconds`, `log_tail` (a status of one job) and `jobs` (a status without `id`). The model reads the text.
- While jobs run, a `Jobs` widget above the editor (TUI only) sits above the subagent panel, whichever started first. Its header `[-] Jobs · 2 running · 4m 2s` counts them and says how long jobs have been running without a break: the time counts from the start of the oldest job in the current unbroken stretch in which at least one job ran, so it keeps counting when an early job ends while a later one still runs (a job that starts as another ends leaves no break), and it starts over after a moment with no running job. It lists the 2 newest as tree rows drawn like the subagent panel's: the title (a job without one: its command), which takes all the room the id and the time leave and is cut with `…` only beyond it, then the id and the elapsed time, followed by a job's time limit when it has one (`└─ ▸ PHP dev server for the login tests · j-3f2a · 2m 10s`, `· 34s of 30m`; `├─` on every row but the last); when the title would get under 12 cells beside the id, the id is left out (`└─ ▸ PHP dev server for… · 2m 10s`); one row in the secondary text color counts the rest and names the shortcut of the [`/jobs` overlay](#the-jobs-overlay) (`... (+3 more jobs — Ctrl+Alt+B to show all)`, as the subagent panel's `... (+3 more subagents — Alt+S to show all)`). It goes away when no job runs. Alt+Shift+J (the default [key](#keybindings)), or a left click on the `[-]` at the start of its header, collapses it to that header, which then starts with `[+]` (`[+] Jobs · 3 running · 4m 2s`) and keeps counting; the same key, or a click on `[+]`, expands it again, and the choice is kept across restarts (see [UI](#ui)).
- A top-level session whose turn ended while its own jobs run alerts itself when it stays parked that way, since only a job's exit message would wake it: see [Own-job alerts](#own-job-alerts-a-top-level-session-parked-on-its-own-jobs).
- A child's jobs are visible to its parent: `subagent_status` lists a child's running jobs and its last 5 finished ones, and opens a job's whole log (`open: "j-3f2a"`); see [Observing children](#observing-children).
- While a job runs in a session whose turn has ended, pi-subagents keeps the session's prompt cache warm under `cacheWarming: "streaming"`, as it does while async children run ([ADR 0004](docs/adr/0004-delegated-cache-warming.md)): Pi's own warmer stops when a run ends, and the job's exit message starts the next turn. Under Pi's default `"idle"` (and `"off"`) pi-subagents adds nothing: Pi's own idle warmer prices a refresh at a 15% chance of a next request, and in a session that holds a custom message (an earlier subagent result or job exit message, or the agent list message of a session saved by an earlier version) it stops when the run ends, so a wait longer than the cache lifetime ends in a cache miss. Set `"cacheWarming": "streaming"` in the global settings to keep waits warm. Warming stops as soon as no job and no async child is left; one wait lasts at most an hour and spends at most one cache miss's cost. If Pi's own warmer makes a warming decision after a run ended, which Pi 1.5.2 never does under `"streaming"`, pi-subagents takes it that Pi now keeps waits warm itself, and makes sure that only one of the two warms the wait: before pi-subagents sent a warm for the wait, it gives the wait to Pi; after, it vetoes Pi's warm for that wait. Later waits are Pi's for the rest of the Pi process. Nothing is shown, because nothing needs doing; the trace log (`PI_SUBAGENT_TRACE_LOG`) records `cache-warming.native-warms-waits`. An extension that overrides every warming decision to "warm" can still undo the veto. With Pi's `notices.cacheWarming` setting on (Notices in `/settings`; `showCacheMissNotices` before Pi 1.6.1), the refreshes show as Pi's own do: one `Cache warmed: $<total>` line that adds up back-to-back refreshes, and a new line only after something else was shown in the chat. On Pi 1.8.0 or later each refresh is stored as Pi's own cache-warming usage entry, so Pi draws that line itself (back-to-back refreshes of pi-subagents share it, also with Pi's own refreshes; a Pi refresh that another extension forced is marked `extension override` and keeps its own line, as Pi does for its own), counts the cost in the footer and in `/session`, and uses the refresh when it estimates cache misses. A refresh that was billed after its wait had already ended counts in the totals too, without a line. A refresh that failed counts nowhere, as Pi's own do; one that returned no token usage shows `Cache refresh returned no token usage. Cache status and cost are unknown.` On Pi before 1.8.0, and in sessions saved by an earlier version, pi-subagents draws the line from its own session entries, and the cost stays out of Pi's totals. A `pi -p` session keeps its run open while its jobs run, so Pi's own warmer covers it. When it cannot be drawn, the error is reported once and the widget stays off for the rest of the session.

In Pi's TUI the operator sees a shorter view, which the model never receives: the log lines come from the end of the result's text (as many as `details` counts), everything else from the result's `details`; the model's text, the structured value and the exit message's text stay as described above. The call reads `▸ Start job` and the title in bold (`▸ Start job PHP dev server`; a title too long for the row is cut with `…`, whole after Ctrl+O), then the command highlighted as bash (inline when it is one short line and fits beside what the view shows, else as a block below) and a dim `· time limit 10m` (collapsed, left to Ctrl+O when the title does not fit beside it; expanded, always shown, on its own row under the title when it does not fit beside it), `▸ Job status j-3f2a` (`· last 50 lines`), `▸ Jobs` (a status without `id`) or `▸ Stop job j-3f2a`. Each fact shows once per block: a start's result is `⏵ j-3f2a · pid 4242`; a status or a stop draws the job as `subagent_status` does, without the id its header already names: ⏵ running, ✓ exited 0, ✗ anything else, the job's title (`⏵ PHP dev server  running 12m 3s · last output 2s ago`; the command once below it after Ctrl+O) and a dim note in the same words (`running 2m 10s · last output 3s ago`, `running 34s of 30m · no output yet` for a job with a time limit, `exited 1 after 12s · ended 1m 0s ago`, `stopping · SIGTERM now, SIGKILL after 2s`). A stop of an ended job says `nothing to stop · exited 0 after 12s` when nothing is left; when it signals what the job left behind, the row keeps the job's note and a warning says `! stopping the 1 process it left behind · SIGTERM now, SIGKILL after 2s`, and when `ps` could not read the group, `! ps could not confirm what its group still holds · nothing signaled`. A status and an exit message show their warnings marked `!` (processes the command left running), then notes such as `log cut 3 times at 64 MiB`, then the end of the log; a log without a line break in its last 64 KiB reads `no complete line in its last 64 KiB`. A list has one entry per job, its title with the id in parentheses (`⏵ PHP dev server (j-3f2a)  running 12m 3s · last output 2s ago`, the command below each entry after Ctrl+O). One layout serves every titled entry shown, so the notes line up, also after Ctrl+O; with the widest `title (id)`, the widest note and the widest first clause (the note up to its first ` · `) it is the first that fits: columns with whole notes; collapsed only, columns with the first clause of every note; collapsed only, columns with titles cut with `…` to the room left, when that room is 12 cells or more; else every entry on two rows or more, its title on the first (whole and wrapped under itself after Ctrl+O, else cut to the row) and `(j-3f2a)  running 12m 3s` indented under it. A collapsed row of a failed start says `failed to start`; its reason shows after Ctrl+O, in the status of the job and in its exit box. Collapsed, a list keeps the newest whole entries that fit in 10 rows at the terminal's width and counts the jobs left out (`... (3 earlier jobs, ctrl+o to expand)`); an empty list reads `none started in this session`. An error is one red `✗` row, with a hint for the rest of a longer message. The exit message is a box like a subagent's result, green for exit 0 and red otherwise, a stopped job included, and neutral when its details cannot be read (`· background job — ended`): `✓ PHP dev server (j-3f2a) — exited 0 after 2m 10s`, the command on one row, its warnings and notes, then the end of the log after a blank row; it never falls back to Pi's Markdown box. Collapsed, each preview (a command block, a log tail, a list) shows at most 10 rows of content at the terminal's width plus one hint that counts the hidden rows, `... (N earlier lines, ctrl+o to expand)` above a log tail (`… N earlier · ctrl+o`, or `… N · ctrl+o`, when the terminal is too narrow for it); the rows shown are exactly the first or last rows Ctrl+O shows. Every collapsed block (a tool row with its call, or an exit message) that hides anything Ctrl+O shows says so once, as Pi's own tools do: its count hint when it draws one, else a dim ` (ctrl+o to expand)` at the end of its title line (`▸ Job status j-3f2a (ctrl+o to expand)`, `✓ job j-3f2a — exited 0 after 2m 10s (ctrl+o to expand)`; on its own dim row right under the title when the title's whole text does not fit beside it, so the hint never cuts the title's facts); a block that hides nothing, and an expanded block, has no hint. The renderer decides it by drawing the block collapsed and expanded at the same width and comparing their text. Ctrl+O shows the whole command once, every log line the result holds, the whole reason of a failed start (a job that failed through another extension's `bash`, whose log already ends with the reason, does not repeat it), and one log row under a start, a status and an exit message: `Log: 01a22dc9/j-3f2a.log` (a log in the job log folder without the folder's own path, which the model's text and the structured value keep whole; any other path with `~` for the home folder), with `· has earlier lines` when the log holds more than the view shows. Log lines are shown as a terminal would show them, without their colors and cursor moves (a carriage return keeps the text after it), and every other control character in a command, a log line or a path is shown escaped, so job output cannot write to the operator's terminal. A single row (a status or a stop) that does not fit gives way in this order: the note's later clauses, then the title, cut with `…` down to 12 cells, then the note's first clause (and the id, where the row has one) move to a row below, indented under the title; the id and the outcome are never cut. Expanded, a single row that does not fit takes the same two-row shape with its whole title and note, wrapped under the title, never under the icon. A title that fits is drawn as it is; a cut ends on a whole character with `…`. An exit box head is one row when `✗ title (id) — outcome` fits whole, else the title on its own rows (wrapped under itself, never cut) and `(j-3f2a) — exited 1 after 12m` indented under it; its short hint ends the title row when it fits there, else takes its own row. A title from saved details or from a call still streaming shows every character a start refuses escaped (`\u202e`, a lone surrogate as `\ud800`). A job saved without a title (before titles existed) draws as it did then: its command in its row (`⏵ npm test  running 2m 10s`, a list row `⏵ j-3f2a  npm test  …`) and `✓ job j-3f2a — exited 0 after 2m 10s` in the exit box. Results saved before this view existed are drawn from what they hold: a start from its details (`⏵ j-3f2a · pid 4242`, and its log path expanded), an exit message with its header from its details (`ended by a signal` when a signal ended the job), and every other result as its whole text, made safe the same way, keeping its end with the earlier-lines hint.

The top-level session has the tool when it can launch subagents, and a child has it with `spawning`. A child that cannot launch subagents has it only when its `tools:` names it exactly (`tools: read, bash, codemode, exec_command`, or `+exec_command` that no later `-exec_command` undoes; a pattern such as `exec_*` or `*` does not opt in): an opt-in for agents that start servers or long benchmarks, so the others do not pay for its schema. The launch then passes `PI_SUBAGENT_EXEC_COMMAND=1` (at launch and on resume; a timeout wrap-up run never has it), and the child's mandatory helper registers the tool with its job lifecycle (exit messages, the durable turn of a `pi -p` child, stopping its jobs when its session ends or on SIGTERM), whatever the child's `extensions:` list and working directory; the rest of pi-subagents is not loaded for it, and when it loads anyway (default extensions) it leaves the tool to the helper. `deny-tools: exec_command` removes it in every case, and [orchestrator mode](#orchestrator-mode) leaves it out. In those sessions, and in every subagent that cannot launch subagents also without `exec_command`, pi-subagents also re-registers Pi's built-in `bash` when a run starts, if it is turned on and no other extension replaced it by then; a turned-off `bash` stays off. Such a subagent gets the job lifecycle from the child's helper at its start (exit messages, the durable turn of a `pi -p` child, stopping its jobs when its session ends or on SIGTERM, `/reload`), so a running `bash` call can be [moved to the background](#moving-a-childs-running-command-to-the-background); the code that moves a call loads only on the first move, and the exit message's renderer then too, or at session start when the session already holds a job or an exit message. Every ordinary call runs Pi's built-in code unchanged. Pi keeps the first registration of a tool name in extension load order: an extension loaded after pi-subagents that registers its own `bash` only after a run started is shadowed by this registration, and one that registers it when it loads or at session start is not. A start whose session's `bash` is another extension's runs through that `bash` as a job, also when that `bash` takes effect while the start runs; in that race the session's permission gates see the command twice. `PI_SUBAGENT_DISABLE_SESSION_BASH=1` keeps pi-subagents from taking over the session's `bash` at all, for an app whose base `bash` is its own (an SDK host, whose `bash` Pi shows as built-in): every start then runs through that `bash` the same way. Children never inherit the switch. A codemode script may call `exec_command` (Pi's `direct` exposure: the tool has no turn contract).

When a listed hidden agent can ask the session and the tool is active, the roster rules add one line: `A subagent's message reaches you only after your whole tool batch returns. While a subagent that can ask you runs, start a command expected to take over a minute with exec_command, do only independent work meanwhile, and rely on its result only after its exit message (exit status and log) arrives.`

Jobs end with the session. When the session ends (quit, `/new`, `/resume`, `/fork`), every running job gets SIGTERM, then SIGKILL when its process group is still there 2 seconds later, and the session waits until every group is gone (or for half a second after the SIGKILL) before it closes; no exit message is sent for them, and the next session in the same process starts without them. A `/reload` keeps the jobs, and their exit messages reach the reloaded session. A `pi -p` parent's run stays open while a job it started runs, as it does for a child (the durable turn, see [Launching and waiting](#launching-and-waiting)).

A crash of the session (SIGKILL, the OOM killer, a machine failure) stops nothing. So every job keeps a crash record while it runs, `<cache folder>/projects/<project>/background-jobs/<session id>-<job id>.json` (see [Where pi-subagents keeps its files](#where-pi-subagents-keeps-its-files)) (its `logPath` names the log in the temp folder), naming the job's shell and the Pi process that started it, each by pid and start time (the Pi process's as `ps` reports it, the shell's as the clock at its spawn); the record goes when the job's processes are known gone (an unproven stop keeps it, and so does a leftover that still runs). Both start times are read at the job's start, so a clock step after that leaves the job unproven for the sweep (reported, never stopped); whole-second rounding in `ps` can move the two by different amounts, which is why a listed process with another start time is never taken for gone. When this process's start cannot be read from `ps`, no record is written and the start result says so. Each time a top-level session starts in the project, pi-subagents sweeps the records in the background and shows one line per record it acted on: it stops a job whose session's process is gone and whose shell is still the recorded one (`Stopped background job j-3f2a of session … (pid 4242), left running when that session's process ended: npm test. Log: …`), removes the record of a job of which nothing runs any more (`… has ended, and nothing it ran is left; its record is removed`), and reports, without signaling anything, a record it cannot prove (a session's process or a job's shell whose pid is listed with another start time, or a group whose shell is gone; also when `ps` cannot be read or a record cannot be read). A session whose process still runs is left alone in silence; a job is stopped only when its session's process is absent from the process table or a zombie, or when that process is the sweeping session's own and no longer holds the job (a job of an earlier session in the same process). A `pi -p` session sees the lines on stderr; a child session never sweeps.

Job logs are temporary, and a log is deleted only on proof that nothing still writes it. Every log has a holder file beside it (`j-3f2a.holder.json`), written before the log exists: the pid and start time of the Pi process that started the job, then of the job's process group once it is spawned, and where its crash records live. A job start whose holder cannot be written does not start. The holder goes only when the job is proven over (its exit with nothing left in its group, a stop that saw the group go, or a later look that finds its leftovers gone); a job not seen stopped, or with leftovers, keeps it. Each session folder also has its creator's holder (`creator.holder.json`). When the top-level session ends (quit, `/new`, `/resume`, `/fork`, or an exit signal), after its jobs are stopped, its folder with every log in it, its subagents' included, is deleted; a `/reload` keeps it. The folder stays instead, without a message, while any holder in it, a subagent's included, names a process or process group that still runs or cannot be proven gone: a job of this session not proven ended, a job whose group still holds processes, a job whose starter is gone before it named the job's group, a holder that cannot be read, or a process table that cannot be read. Every file with a holder's name counts as a holder: one that is a link, a folder or another file that is not a regular file is not followed and reads as a holder that cannot be read. A holder names the job's process group, but a process that left that group (`setsid`) can keep writing the log after the group is gone; so a deletion also checks, once per cleanup, which files this user's processes have open (Linux: `/proc/<pid>/fd`; macOS: `lsof +D`, trusted only when it lists this process's own open handle on that folder) and keeps a folder or log that one of them has open, or whose state it cannot read: a process of this user whose open files cannot be read and that started after the file existed (Linux shows a non-dumpable process such as `sshd-session` that way), or a check that fails (`lsof` missing). A deletion then renames the folder to `.deleting-<pid>-…` and reads its holders again: a subagent that started a job in it meanwhile made the folder differ, and it goes back under its name (also when that second read fails); a subagent that tries to start a job after the rename finds no folder, so no job starts in a folder being deleted. Each Pi process has a folder of its own, so a second process with the same session open never deletes the first one's logs. The folder of a session whose process is gone (a crash) stays until a top-level session start's sweep proves every holder in it gone (above, after that sweep has handled the crash records the holders name, other projects' included); that sweep then deletes it in the same way, as it does a folder left at a session's end once nothing holds it any more, a `.creating-<pid>-` folder whose pid no process has, and a `.deleting-<pid>-` folder whose pid no process has (a crash in the middle of a deletion), which goes back under its name when a holder in it still names a running or unproven process or a file in it is open, so that job's log path works again (when the name is taken again meanwhile it stays, and the sweep's notice says so: `Kept the job log folder …`); it never touches the folder of a process that still runs, one it cannot prove gone (also when `ps` cannot be read), or a folder without its creator's holder. A log of a session that ended reads as gone (`Its log <path> is gone: job logs live in the temp folder and are removed when their top-level session ends (or the oldest first when all job logs pass 256 MiB).`), in a `status` and in `subagent_status`, also for a resumed session whose old messages name it. Besides, all job logs in `pi-jobs-<uid>` together are kept under 256 MiB, pruned at every top-level session start and at every job's end, the oldest first. Never removed: a log with a holder (a job of any process that is not proven over), a log a process has open or that the check above cannot clear, the log of the job whose end runs the prune, of a job that runs or still has a leftover in this process, and any log changed within the last minute. Log names are never reused, and the prune checks the holder, the open files and that the file is still the one it chose right before it removes it, so it never removes a log written after it looked. The sweep's notice counts the removed logs; a prune that fails at a job's end is said in that job's exit message. There is no age limit: a log lives as long as its session, or until the size cap takes it. Limits: a process that left the job's process group (`setsid`) is neither stopped nor reported (only its open log is kept); the open-file check sees only this user's processes (a `sudo` command that inherited the log is not seen), its macOS branch (`lsof`) has been run only on Linux, and a writer that forks and closes its own copy while the check passes it can be missed; the exit message shows only the end of the log; a job's processes that cannot be proven the job's (by pid and start time, within 5 seconds; a clock stepped by more than that between the start and the sweep breaks the proof) are reported, never signaled.

### Migrating from `caller_ping` (3.0.0)

Version 3.0.0 removes the `caller_ping` tool, with no alias. Agent files and prompts that told a child to call `caller_ping` should tell it to call `subagent_message` with `kind: "question"` and `to: "parent"`. Differences:

- The question is plain text, like every message. Put long content in a file and send its path.
- A question does not always end the run: when the parent can answer live, the child keeps working and gets the answer as a message.
- `deny-tools: caller_ping` has no effect, because no tool has that name. To keep a child from asking, use `deny-tools: subagent_message` or `message-to: none`; both also take away its notes and requests to the parent.

## Messaging a running child

A parent can send a short note or request to one of its running direct children with the `subagent_message` tool, and a running child can send one to its parent (see "Messaging your parent" below). The top-level session has the tool when it can launch subagents; every subagent has it to reach its parent, plus its own running children when it has `spawning`. Members can also message other members of the tree within their message rules; see [Messaging anyone in the tree](#messaging-anyone-in-the-tree). A question still goes only from a child to its own parent. [ADR 0006](docs/adr/0006-tree-members-message-through-file-inboxes.md) records the whole design.

`subagent_message({ to, message, kind, reply_to })`:

- `to`: the child's name when it is unique, or its id.
- `message`: plain text of any length. Put long content in a file and send its path.
- `kind`: `note` (the default) is read at the child's next step and does not wake an idle child (a child's note to its own parent does; see "Messaging your parent"), except a note that answers the child's open question (`reply_to` its id), which wakes it as a `request` does (see [Asking the parent a question](#asking-the-parent-a-question)); after Escape stopped the child, no message wakes it until someone types in its pane. `request` also wakes an idle interactive child. `question` goes only from a child to its own parent; see [Asking the parent a question](#asking-the-parent-a-question). `interrupt` goes only from a parent to its own direct child and stops the child's running call so that it reads the message now; see [Interrupting a child's running call](#interrupting-a-childs-running-call). `background` goes only from a parent to its own direct child and moves the child's one running `bash` call into a background job of the child, so the child goes on while the command runs; see [Moving a child's running command to the background](#moving-a-childs-running-command-to-the-background).
- `reply_to`: the id of the message this one answers, such as `m-1a2b3c4d`. Any other value is refused.

How the child sees it: the child's runtime adds the message to the child's session under a header it writes itself, for example `Message m-1a2b3c4d from your parent root (top-level session) · request`. The header says the message comes from the parent, can change the task, is not from the user, and grants no permissions. Slash commands and `/skill:` text in a message stay plain text. A child that is working sees the message at its next tool boundary; a `note` or `request` cannot interrupt a running tool call (only kind `interrupt` can, below), and the same holds for a parent that runs a tool while a child asks it (see [Long commands while a child can ask](#long-commands-while-a-child-can-ask-exec_command)). The one call that ends on a message is `subagent_wait_answer`: the answer, a `request` or a child's `question` ends the wait (see [Waiting for the answer](#waiting-for-the-answer)). While a session compacts its context, or is otherwise busy without a model run, messages wait in its inbox (the sender gets `Queued`) and are delivered by the session's state once that ends. After the operator stops a run with Escape, the session takes messages without a turn, so mail does not restart what the operator stopped, until the operator types again. A message that arrives while a run is still ending (Pi's end-of-run handlers of other extensions still running, also across a `/reload` in that moment) waits in the inbox until the run has ended, so an Escape reported late still counts. A background (`pi -p`) child reads its inbox one last time just before its run ends and then takes one more model request to act on what it found; messages that arrive after that wait until a `subagent_resume`, unless the child asks its parent a question in that request and waits for the answer with `subagent_wait_answer`: the wait reads the inbox again until the run's next end. While its own children or background jobs still run (its durable turn, see [Launching and waiting](#launching-and-waiting)), it keeps reading: a message that arrives while its run waits for them continues the run, and the last read comes after the last child and the last job have reported.

What the tool returns (a receipt): `Accepted by scout (running bash for 12s)` when the child's runtime took the message, with the child's state (the open tool and its age, `working`, or `idle`; while the child waits for the answer to its question, `waiting for your answer to m-1a2b3c4d; this request ends its wait`, or for a note `waiting for your answer to m-1a2b3c4d; it reads this note when the wait ends: reply with reply_to m-1a2b3c4d, or send a request`); `Queued for scout: no receipt yet` when no runtime took it within about 2 seconds; `Dropped by scout: <reason>` when the child refused it, for example when its message-from rule does not allow the sender. A receipt never means the model read the message. The tool refuses before sending when the child is unknown or ambiguous (with the list of running children), when it has ended (use `subagent_resume` and put the message in its task; a `no-session` child cannot be resumed, so launch a new one), and when it belongs to an `llm-as-a-verifier` run.

What the screen shows: in the top-level session's TUI, a sent message reads `📨 Message sent to scout (scout)` (`Request`, `Question`, `Interrupt` or `Reply` for the other kinds), then the message, then one status line: `✓ Delivered · reads it after its bash call (12s so far)` (the receipt's state in plain words), `◔ Queued: no receipt yet`, or `✗ Dropped: <reason>`. The header names the receiver the tool resolved, with its agent type, also when the model addressed it by id or tree path; a message to the parent shows `parent` with no agent type. Until the result arrives, the header shows the address the model wrote. A message the tool refused reads `Message not sent to scout`, with the refusal. A received message reads `📬 Message received from scout (worker)`, with the sender's text alone on a purple-tinted background, so it stands apart from tool calls; the header and the lines that the runtime writes for the model stay out of view. When it is not certain where the sender's text starts and ends, for example because the text or the sender's folder holds those runtime lines itself, the screen shows the whole text the model read. The screen shows no message ids; the model still gets them in the receipt and the header.

How it works: each child has an inbox folder beside its session file, `<session file>.inbox/` (mode 0700, letters 0600). The sender writes a letter there through a temporary file and a rename; the child's runtime claims it by moving it into `claimed/` and deletes it only after the child's session file records the message, found by the message id in the entry's details (never by a text match). That check reads only what was appended to the session file since the last check. The child recognizes its parent through `PI_SUBAGENT_PARENT_INBOX`. All sessions run as the same user, so the sender's identity is cooperative, not authenticated.

A message is shown once, also across an Escape, a crash or a `/reload`, in a child and in a parent alike:

- Escape: Pi's TUI drops every queued message when you press Escape. When the stopped run ends, the runtime records each message it had queued and the session does not hold, once, without starting a turn; the model reads it with your next prompt. A message that arrives after Escape, or between two model requests of a run, waits in the inbox until the run ends and is then recorded without a turn.
- Crash: when the session starts again (a `subagent_resume` of a child, or a resumed top-level session), its runtime shows each message left in `claimed/` that the session does not hold, once, without a turn, and deletes the ones its session file already records. The sender is not told again.
- `/reload`: one runtime reads the inbox, and a message shown before the reload is not shown again. A message that arrives during the reload is handled right after the reloaded runtime starts (other extensions may still be finishing their own start), as it would be a moment later: in an idle interactive session a `request`, a child's note or question, or an answer to the open question starts a turn, unless Escape stopped the session.
- A `no-session` child writes no session file, so its claimed messages stay in `claimed/` until its process quits and die with it, while their senders were told only `Accepted`. Within the process, an Escape does not lose them.

Who may message whom follows each agent's `message-to` and `message-from` fields; see [Message rules](#message-rules).

### Interrupting a child's running call

A child stuck in a long command reads a `note` or `request` only after that command ends. `subagent_message({ to, message, kind: "interrupt" })` reaches it now. Only a direct parent may send it, to its own child; any other sender is refused before sending, and the child drops one that does not come from its parent. The child's runtime acts by the child's state:

- Run active: it records the running calls (name, arguments, how long each ran), stops the run with Pi's abort, which ends the running tool call and the model request (a codemode script stops with its nested calls; a `subagent` call that waits for its child, also with `async: false`, stops that child; the operator's Escape still leaves an `async: false` child running), and starts the next run in the same process with your message and a line saying that the parent interrupted the run on purpose, which call it stopped and how long that call ran. The child process never exits and gets no signal from this path; auto-exit stays as configured, and the child is not treated as stopped by the operator.
- Holding while its own children or jobs run (the durable turn), or waiting for your answer with `subagent_wait_answer`: nothing is stopped; the message is delivered as a `request` is.
- Idle: nothing is stopped; the message wakes the child as a `request` does.

The child confirms through its inbox's receipts (`receipts/<message id>.resumed.json`, written when the next run takes the message), which exist also with `PI_SUBAGENT_DISABLE_OBSERVATION=1`; its state file (`<session file>.state`, field `interrupt`) adds the stopped calls for display. The call waits up to about 10 seconds for the confirmation and returns `Interrupted scout: stopped bash {"command":"…"} after 4m 12s; your message started its next run`, or, when the call does not end on the abort (a tool that ignores Pi's abort signal), `Interrupt sent to scout: not stopped yet (bash still running 4m 22s); the message is delivered when the call ends` (said only when the child's state file shows a call that began before the interrupt still running); without such evidence it says `not confirmed` and suggests `subagent_status`. The state file's `resumedAt` also counts as the confirmation when the receipt is missing. The interrupt stays pending until that call ends; nothing kills the child automatically. Use `subagent_kill` and `subagent_resume` when it must stop now. For an idle or holding child the result says `Delivered without stopping`. A child that runs an older pi-subagents does not know the kind: it drops the letter as unreadable (`Dropped by scout: the letter could not be read`), and the result says to send a `request` instead. The operator's Escape after an interrupt is still an Escape. An interrupt passes the four-unread-letters limit, and the same interrupt text sent again within 10 seconds is dropped as a duplicate only when it was sent before the first one's new run started.

Turn messaging off with `PI_SUBAGENT_DISABLE_MESSAGING=1` (no tool, no inbox), or remove the tool for one agent with `deny-tools: subagent_message` or `message-to: none`. `llm-as-a-verifier` attempts have neither the tool nor an inbox: a message written into an attempt's inbox path by other means is deleted unread and answered `Dropped by <attempt>: verifier attempts receive no messages`. The timeout wrap-up run has no tool. Orchestrator mode keeps the tool. Messaging off also means no questions: a child without the tool cannot ask its parent, so a child that needs input ends with its report.

### Moving a child's running command to the background

A child whose `bash` command runs long but should finish (a build, a test suite, a server it waits for) can keep that command running and go on with its work: `subagent_message({ to, message, kind: "background" })` moves the call into a background job of the child, without stopping the command. [ADR 0011](docs/adr/0011-a-running-bash-call-can-move-to-the-background.md) records the decision. The rules of `interrupt` apply: only a direct parent may send it, to its own child; any other sender is refused before sending, and the child drops one that does not come from its parent. It passes the four-unread-letters limit and is never held back by the delivery window. The child's runtime acts by the child's state:

- Run active and exactly one `bash` call of pi-subagents runs, top-level or nested in a codemode script, and it started strictly before the letter was sent and before the child's runtime first saw the letter: that call becomes a job. A top-level call returns at once with the text below as its result; a nested call fails with it as its error, so the script does not run its next step as if the command had finished (a script that catches the error goes on). The text, for a parent `root` with a note:

  ```
  bash: your parent (root) moved this command to the background after 2m 10s.
  It still runs as job j-3f2a and has not finished. Do not rely on its result and do not start it again.
  Its exit status and the end of its log arrive later as a message by themselves.
  To look now: exec_command({ action: "status", id: "j-3f2a" }). To end it: action "stop".
  Log: /tmp/pi-jobs-1000/01a22dc9-5e1f0a/j-3f2a-3c9f0e7a1b2d4c68.log (the latest output Pi keeps, replaced as it changes; not always the whole output)
  Your parent's note: "this build hangs on the lock file, look at the log"
  Last 20 lines of the log so far:
    Compiling web bundle (412 of 980 modules)
    waiting for lock on .cache/build.lock
  ```

  Without a note there is no note line; with no output yet the last lines read `The log is empty.`. A child without `exec_command` reads `It ends by itself or with this session; you have no tool to stop it.` (with `, at its 600 s timeout,` when the call set one) in place of the fourth line. The note is quoted, its quotes, line breaks, control characters and direction marks escaped, and cut at 500 bytes; each log line is indented as output.
- The one `bash` call that runs started after the letter was sent (the call the parent saw ended, and another began before the child read the letter), in the same millisecond, or after the child's runtime first saw the letter in its inbox: nothing moves (`the bash call that runs now started after the letter was sent`). The send time and the call's start come from the same machine's clock; the last check counts the calls the child started, not time, so a clock stepped back can admit a later call only in the moment between the letter's write and the child's first look at its inbox.
- Several `bash` calls run: nothing moves, and the result lists them with how long each ran. Send `interrupt` to stop them, or wait.
- No `bash` call runs (another tool, a `subagent` wait, a codemode script between two commands): nothing moves; the result names the running call and points to `interrupt`.
- Idle, or holding while its own children or jobs run (the durable turn): nothing moves.

Whatever moved, the note also reaches the child as an ordinary message from its parent, with the header that says it can change the task and grants no permissions, at the child's next tool boundary (an idle interactive child is woken as by a `request`). So a codemode script that caught the moved call's error and dropped it still lets the child read the note. A letter without text that finds nothing to move is deleted and wakes nobody; one that moves a call adds nothing to the child's chat. The child acts on each letter once: a claimed letter that a crash or `/reload` shows again is only shown, never moved again. The same text sent again after the child acted on the first one asks again; one sent before that is a duplicate.

The sender's call waits up to about 10 seconds for the child's move receipt (`receipts/<message id>.moved.json` in the child's inbox, written also with `PI_SUBAGENT_DISABLE_OBSERVATION=1`) and returns what the child's runtime did, never that its model went on:

- `Moved scout's bash call to the background: job j-3f2a (npm run build, ran 4m 12s). The call returned. Its exit message goes to scout, not to you. Message id: m-1a2b3c4d.` When the call was nested: `The call returned; inside the script that made it, the call failed with an error; the script goes on only where it catches that error`; when other calls of the child's batch still run: `other calls of its batch still keep its turn open: read`. A child without `exec_command` adds `scout has no exec_command, so the job cannot be stopped: it ends by itself, at its own timeout, or with scout.`
- `Nothing moved in scout: 2 bash calls run: npm test (3m 2s), npm run lint (41s). Your note is delivered as a request (running bash for 3m 2s).`, or `no bash call of its run is running (running codemode for 12s)` followed by `To stop that call instead, send kind "interrupt".`, or `it was not running a call`; for a letter without text `Your letter had no text, so nothing was delivered.`
- `Not moved in scout: that bash call is no longer running.` when the call ended between the child's check and the move, and `Move asked of scout: not confirmed` (with a pointer to `subagent_status`) when no receipt came, the wait was stopped, or the receipt could not be read (also one without a verdict, a refusal without its reason, or a move without its job id and facts): the move may have happened. Both say what was delivered: `Your note is delivered as a request.`, or for a letter without text `Your letter had no text, so nothing was delivered.`
- The chat row of the call shows the move's verdict apart from the delivery: `✓ Moved`, `✗ Not moved` or `? Not confirmed`, then what the child got. Every command, reason and name in it is drawn with its terminal sequences and direction marks escaped.
- A child that runs an older pi-subagents does not know the kind and drops the letter as unreadable; the result says to send `interrupt` or `request` instead.

What a moved job is: the command Pi's own `bash` already started, handed over at the call (Pi's process handling, output limits and the call's own `timeout` stay in force). It is not a spawned job: it has no process id, no crash record, no leftover report and no log cap. Its log holds Pi's latest output snapshot, the last lines Pi keeps, replaced on each update; the exit message names Pi's own full-output file when Pi saved one. It keeps the call's start time, and its exit message tells an exit code, Pi's timeout, or a failure while it ran. After the move, Escape, an `interrupt` and the end of the run no longer stop the command; a graceful end of the child's session stops it (a quit, `/new`, `/resume`, `/fork`, or the SIGTERM of a stop through pi-subagents or of the timeout wrap-up, which replaces the child's process, when the child's Pi handles it before its grace period ends). Any forced end of the Pi process (a SIGKILL, also the one pi-subagents itself sends when a subagent it stops or the timeout wrap-up replaces does not exit within its grace period, a crash, the OOM killer) runs none of that cleanup: the command Pi's `bash` started runs in a process group of its own and can go on after the child is gone, and a moved job leaves no crash record that a later session could find, so check for the command (`ps`) before you start it again. A `pi -p` child holds its run until the job's exit message (its durable turn); with `PI_SUBAGENT_DISABLE_DURABLE_TURN=1` it refuses the move with that reason. A child with `exec_command` can look at the job and stop it; in a child without it, neither the child nor the parent can stop the job in this version.

Which sessions can move a call: every session whose `bash` is pi-subagents' own, which includes every subagent that cannot launch subagents, also without `exec_command` (see [Long commands while a child can ask](#long-commands-while-a-child-can-ask-exec_command)). A child whose `bash` another extension replaced, that runs with `PI_SUBAGENT_DISABLE_SESSION_BASH=1`, or whose `bash` is off has no movable call, and the result says why. The move code and the exit message's renderer need `typebox` (and the renderer `pi-tui`), which they load only at the first move (the renderer also at session start when the session already holds a job or an earlier exit message, after a `/reload` or a resume): a session where they cannot load, such as a child whose Pi runtime does not provide `typebox`, refuses every move with `the move code could not be loaded: <reason>`, and the command keeps running in the foreground as an ordinary call. The operator can move a call too, from the [`/jobs` overlay](#the-jobs-overlay): its letter carries the call the overlay showed, by its id and the random invocation id the child's state file recorded for it, and an origin that the overlay's runtime writes (a model's tool arguments cannot set either), and the child then moves that call or nothing (`that bash call is no longer running`, also for a later call that reuses the id) and says `the operator moved this command` with `Operator's note`. The idle alert and the `subagent_status` hint for a long `bash` call name `kind: "background"` beside `kind: "interrupt"`.

### Messaging your parent

A running child sends to its parent with `to: "parent"` (a `note`, a `request`, or a `question`; see [Asking the parent a question](#asking-the-parent-a-question)). The child's own `message-to` must allow its parent, and the parent's `message-from` must allow the child; see [Message rules](#message-rules). A top-level parent accepts every child, since its own rules are `all`. The parent's runtime shows the message under a header it writes itself, for example `Message m-1a2b3c4d from your child scout (worker) · note`, and says that the child's claims are to verify before relying on them. Delivery follows the parent's state as for a child: a working parent sees it at its next tool boundary, an idle interactive parent is woken by a note, a request or a question (a parent waits for its children, so a child's note gets its turn, unlike a note between other members), and a `pi -p` parent that waits for its children in its durable turn continues its run with the message; a `pi -p` parent is never woken after its run has ended.

The receipt names the parent's state, taken from the parent's own runtime, never from the message:

- `Accepted by parent (idle; this note starts a turn)` or `(idle; this request starts a turn)`.
- `Accepted by parent (recorded without a turn because the session was stopped)`: the operator stopped the parent's last run with Escape and has not typed since; the parent reads the message at its next turn.
- `Accepted by parent (running bash for 12s)`: the parent is inside that tool.
- `Accepted by parent (waiting for its parent's answer to m-1a2b3c4d; this request ends its wait)`: the parent, itself a child, waits for the answer to its own question; a `request` or a `question` ends that wait, and `it reads this note when the wait ends (a request would end it)` says that a note does not.
- `Accepted by parent (waiting for your result; your parent reads this after you finish)`: the parent waits for this child's result (a synchronous launch or resume, a mixed batch, or any launch from a `pi -p` parent without the durable turn). The message lands after the child's result.

Every launch, resume and timeout wrap-up restart passes the parent's inbox in `PI_SUBAGENT_PARENT_INBOX`, and the parent's agent in `PI_SUBAGENT_PARENT_AGENT` (empty for the top-level session), for `standalone`, `lineage-only` and `fork` children alike. A child's own inbox stays beside its session file, so a resumed child keeps it. The top-level session starts reading its inbox at its first launch, and after a `/reload` one runtime keeps reading it. A saved session that is resumed, in a new Pi process or with `/resume` after `/new`, starts reading at once when its tree directory has members or its transcript records a launch (the tree directory also covers a crash before a launch returned its result), so it gets what its children wrote while it was away; it knows them from its own launch records (the `subagent` and `subagent_resume` results, which name each child's inbox, also for a `no-session` child, and the inbox of the session that started it), never from what a letter claims. A fork child's transcript starts with a copy of its parent's launches; those siblings are not its children. A top-level session without a session file (`pi --no-session`) gets a private temporary inbox, `<os.tmpdir()>/pi-subagents-inbox-<pid>-<random>/` (mode 0700), which it removes when Pi quits; it cannot receive after its process exits.

### Message rules

Two agent fields decide who may message whom: `message-to` (whom this agent may send to) and `message-from` (who may send to it). A message passes only when both allow it: the sender's `message-to` must match the receiver, and the receiver's `message-from` must match the sender. The sender's tool refuses a message that its own rule or the receiver's rule does not allow, before it writes anything; the receiver's runtime checks its own `message-from` again and drops the message if the rule does not allow it. Each side matches the other member as its own runtime knows it (a child knows its parent's agent from its launch, a parent knows a child's name and agent from the launch record), never by the agent a message claims. The receiver's header shows the same runtime-known agent, and the runtime-known name except for a parent that is itself a subagent, whose name no launch passes. When a field is unset, its rule is `parent, children`. The top-level session has no agent file: its own rules are `all`, but a receiver's `message-from` still applies to it.

Each rule is a comma-separated list of selectors, relative to the agent that owns the field:

| Selector | Matches |
| --- | --- |
| `all` | Every other member of the tree |
| `none` | Nobody. It must be the only selector. On `message-to`, the agent gets no `subagent_message` tool |
| `parent`, `children`, `siblings`, `ancestors`, `descendants` | The members in that relation |
| `root` | The top-level session |
| `<agent>` | Any member launched from that agent file |
| `<relation>:<agent>` | The members in that relation launched from that agent file, for example `children:scout` |
| `-<selector>` | An exclusion. A member that any exclusion matches is never matched |

Positive selectors add up, and the order does not matter. A list of only exclusions narrows the default: `message-from: -children` allows only the parent. A member never matches itself.

```yaml
---
name: worker
message-to: parent, siblings:reviewer
message-from: all, -siblings:worker
---
```

The agent fails to load when a field is set on more than one line, when a rule has an empty value or an empty entry (`parent,,children`, also when it holds only spaces), mixes `none` with other selectors, uses a relation that is not one of the five before a colon (`root:worker`), or names an agent that has no agent file. Disabled agents count as known. An agent named like a keyword (`all`, `none`, `parent`, `children`, `siblings`, `ancestors`, `descendants`, `root`) also fails to load, and so does any unknown frontmatter key that starts with `message` or `observ` (for example `message_to`), so that a typo never changes the reach in silence. Spaces before the colon and quotes around the key do not hide a field: `message-to : none` and `"message-to": none` are read as `message-to: none`.

The rules a child launched with stay with it: a resume and a timeout wrap-up use the rules from its first launch, also after its agent file changes.

### Messaging anyone in the tree

With rules that allow it on both sides, any member can message any other member of its tree: siblings, cousins, a grandchild, an ancestor, or the top-level session. `to` accepts `parent`, `root`, a member id, a tree path such as `root/auth-scout/fixer`, or a name when it is unique in the tree. Sending to yourself is refused. An unknown or ambiguous address is refused with a list of at most 20 members you can reach, parent and children first, filtered by your `message-to` and each receiver's `message-from`. A name that now points to another member than the one you last messaged under it is refused with both candidates; use an id then. A member that has ended, your parent included, is refused with `subagent_resume` guidance (a `no-session` member cannot be resumed).

`to` can also name a group, to send one `note` or `request` to several members in one call: `all`, `children`, `siblings`, `ancestors`, `descendants`, `<relation>:<agent>` such as `children:scout`, or a comma-separated list of [message-rule](#message-rules) selectors such as `children, -children:reviewer` or `siblings, -worker`. A list takes the whole selector grammar, bare agent names and exclusion-only lists included (`-children:reviewer` alone narrows the default `parent, children`); only a standalone bare word stays a member name. A text reads as a group when it is one of those five words in any case, or holds a comma or a colon. A name can do so too (a resumed child keeps the name it had, which no launch rule checked), so when `to` reads as a group and also names a member as a single address would (id, tree path, or name in any case), the call is refused before anything is written: the refusal names the member with its id and gives another spelling of the group, for example `Refused: "all" reads as a group address and also names all (worker, id 1a2b3c4d, root/all); nothing was sent. To message the member, use its id "1a2b3c4d"; to message the group, write "all, all".` A text that names a member and does not parse as a group goes to that member. The group reaches every running member the selector matches that your `message-to` and the member's `message-from` both allow, never yourself, a member that has ended (it is skipped, not resumed), a parent whose process is proven gone, or an `llm-as-a-verifier` attempt. Each receiver gets its own letter through the same checks as a single send (the unread limit, duplicates and the log), and a refusal or failure at one receiver does not stop the others: the result lists each receiver with its id and its outcome (accepted, queued, dropped, refused or failed, and why), and its details hold one receipt per receiver. A failed receiver's line says whether its letter may already have been written (`Failed: … The letter may already have been written; check with the receiver before you send it again.`) or not (`Failed before writing: … Nothing was written.`). A group that matches no running member you can reach is refused with the list of members you can reach. A `question`, `interrupt` or `background` move, and any `reply_to` (also an empty one), go to one member: a group with them is refused before anything is written.

Messages to members that are neither your parent nor your children (sideways and long-hop messages) follow the same [limits](#limits) as family messages; only the rules of both sides decide who may talk. The receiver's header names the sender's relation and tree path; a message from a sibling or any other non-family member is marked as information only, and only the parent can change the task. A child whose rules allow siblings gets one line in its task that lists the running siblings it may message (name, agent, id).

The tree directory lives in `tree/` in the top-level session's [cache folder](#where-pi-subagents-keeps-its-files) (`.../projects/<project>/sessions/<session id>/tree`, mode 0700): one member record per member, written when the member starts, resumes or exits, and `log.jsonl` with the sender, receiver, id, kind, size, verdict and time of every message, questions included, never the body. A question has the verdict of its receipt; when the parent has no running process, no letter is written and the entry says `declined` with the detail `no running parent process`. Children find it through `PI_SUBAGENT_TREE_DIR`, which every launch, resume and timeout wrap-up sets. A resumed top-level session rejoins its tree, so its earlier children stay addressable; a top-level session without a session file uses a temporary tree that is removed when it quits. One process at a time owns a top-level session's messages (the lock is `root-owner.lock/` in the tree directory): when a second Pi process opens a session that a live process already has open (two `pi --session` runs, or a resume while the first process still runs), the second one still launches children into the same tree, but it writes no root record, does not read the session's inbox, and its `subagent_message` answers `Refused: another live process (pid …) has this session open and owns its messages; send from that process.` Once the owning process has ended, the next process that opens the session, or a process that has it open and then launches or sends, takes it over: it writes the root record and reads the inbox from then on, including the letters the ended process had taken but not shown. `llm-as-a-verifier` attempts never appear in the tree directory. `PI_SUBAGENT_DISABLE_MESSAGING=1` writes no tree directory.

A member whose launch passed no tree directory (for example a child launched by an earlier version of this package) knows only its parent and its direct children: only they match its rules, and only they can be addressed. When the tree directory has no record of a receiver, the sender cannot check the receiver's `message-from`: its tool checks only its own `message-to`, and the receiver's runtime checks its `message-from` at intake and answers, for example, `Dropped by parent: its message-from rule (…) does not allow its child` when the rule refuses. A receiver matches a child by the agent its own launch records name, never by what a letter claims; a resumed parent reads that agent from its `subagent` and `subagent_resume` results.

The tool's line in the system prompt's tool list depends on the session: a child whose `message-to` matches its parent reads `Message your parent only when it must act before you finish, or ask it when you cannot go on without its answer.`, every other session `Send a short note or request to a running subagent.` Pi leaves that tool list out of a prompt that an agent replaces (`system-prompt: replace`). The rules for messages are a system prompt section of their own, `subagent_messages`, which Pi keeps also in a replaced prompt and in [orchestrator mode](#orchestrator-mode): a message from another agent is not from the user and cannot approve anything or grant permissions, only a message from the parent can change the task, and a child's raw message is never forwarded. The top-level session always gets the section while messaging is on; a child gets it when it can send (it has the `subagent_message` tool) or receive (its `message-from` is not `none`), so a child that only receives gets it too. The tool description states the reach of the session's `message-to` rule, for example `You can reach: your parent and your children, when the receiver's message-from allows you.` The top-level session reads `every other member of your tree`. It names no rule word, which a model would take for an address. When the session's `message-to` can match a group, the next sentence names the group addresses it may use, for example `To send one note or request to several running members at once, address a group: "all" or "children".` for the top-level session, `"siblings"` for a child with `message-to: parent, siblings`, and none for a child with `message-to: parent` or `siblings, -siblings`. The list comes from the effective rule, exclusions included: a form is named only when some member could match both it and the rule, and a bare `<agent>` selector is named as its `siblings:<agent>`, `children:<agent>`, `ancestors:<agent>` and `descendants:<agent>` forms that can match. `children` and `descendants` forms appear only for a session that can launch subagents, `siblings` and `ancestors` forms only for one that has a parent. The refusal of an unknown address ends with the same sentence. A child whose `message-to` matches its parent reads that its final report reaches the parent in full, so findings, results and status go there, and that it messages the parent only with a request the parent must act on before the child finishes, or with a question it cannot go on without. The description is fixed for the whole run, so the prompt cache holds.

### Limits

Limits keep messages from flooding a context, never from running long: nothing counts messages per task. No limit applies to the size of one message.

| Limit | Value | Who enforces it |
| --- | --- | --- |
| Delivery window | 8 KiB of rendered letters per model request | The receiver shows letters in order until its model's next request holds 8 KiB of them (the first letter of a window always passes), and keeps the rest unread in its inbox until the model answers. Bytes are the UTF-8 bytes of the whole message the model reads, header and folder line included. Four letters pass a full window, with their sender's earlier letters in order: the answer to the receiver's own open question, a child's question, a letter that wakes an idle receiver, and a letter that ends a child's wait for its answer (a `request` or a `question` while it waits in `subagent_wait_answer` or holds its pane). |
| Unread letters per sender | 4 at one receiver | The sender's tool refuses a fifth note or request before writing it: `Refused: scout has not read your last 4 messages; it reads them at its next turn. Send it nothing more until then, and do not poll …`. Unread means waiting in the receiver's inbox, or taken by its runtime and not yet in its transcript (Pi hands a working model one queued message per turn), so the limit clears as the receiver's model reads. A question, and a reply to the recipient's open question, are never refused for it. |
| Duplicates | Identical text of the same kind with the same `reply_to` from one sender within 10 s | The receiver drops a note or request. The same answer to two different questions passes, the same text as a `request` after a `note` passes (an escalation, not a repeat), and a question is never a duplicate: one open question per member already stops a retry loop. |

The window counts what the next request will hold: the letters in the model's context since its last answer (on the branch the session is on), and the letters shown that the session does not hold yet, such as queued messages. A new window opens when the model answers, never on a timer: an idle session gets one window, and the next after its model's next answer. Letters shown again after a crash or an Escape count too, and a queued message counts until the model reads it, so the queue stays under one window. Pi delivers queued steers one per turn by default (`steeringMode: one-at-a-time`), and all at once under `steeringMode: all`; the window holds in both modes. A print-mode child that ends with letters still unread leaves them in its inbox for a resume.

What this does not bound: how long two members keep talking. Each letter costs the receiver a model request (one per letter while it works, one run per wake while it is idle), so a confused pair can run up cost over time; `timeout` and `idle-timeout` in the agent file are the brake for children that run without a human.

## Resuming child sessions

`subagent_resume` starts an existing child session again. You can pass a follow-up task.

The other fields are optional. `model` and `thinking` change the model for this resume only, unless the agent file sets `allow-model-override: false`. `name`, `agent`, and `mode` (`background` or `interactive`) are fallbacks: they apply only when the session did not save a title, an agent, or a mode.

Resume tries to preserve the original launch shape: mode, model, prompt style, cwd, tools, extensions, and lifecycle settings. A resumed child should continue as the same child, even if the agent file changed after the first launch.

A session cannot resume itself, because its own process still writes the file. `subagent_resume` refuses it, also through a symlink: `Session <session file> is this session itself, and its process is still running. Launch a subagent for the work instead.`

Within one Pi process, a saved session runs at most one child at a time. A resume of a session whose child this process is still starting, from `subagent_resume` or from the `/subagents` overlay, fails without starting a second child: `Session <session file> is already being resumed by another call, and its child is still starting. Wait for that resume to finish; a second child is not started.` After the start, a resume of a session whose child this process tracks as running fails with `Use subagent_kill first or wait for it to complete.` Both checks recognize the session file through a symlink, a hard link or a relative path; a relative path names the file in the caller's folder, and the child gets its absolute path. A resume that failed before its child started leaves the session free to resume again. If saving the new launch settings fails after the child starts, it keeps running. The resume reply warns that the next resume will use the last saved settings. If Pi cannot confirm whether an interactive child started and cannot close its terminal, it warns and tracks that terminal rather than starting another child. If Pi cannot identify an existing session file, it refuses the resume rather than risk a second writer.

This is not a lock on the file: another Pi process does not see these starts and children, and neither does the next parent see a child that kept running after its parent ended (`parent-close-policy: continue`). Do not resume one session from two Pi processes.

Do not resume attempt sessions of an `llm-as-a-verifier` launch. New attempts carry a `<session file>.vf-attempt` sidecar in every session mode, including `session-mode: standalone`. `subagent_resume` refuses attempts identified by their launch metadata or sidecar from every caller, even if the run folder was deleted:

```text
Cannot resume session <session file>: it is attempt w<i> of the llm-as-a-verifier run <run id>; attempt sessions are not resumable. Launch the agent again for follow-up work.
```

Keep the `.vf-attempt` sidecar beside its session file. If resume needs this sidecar and it cannot be read or is malformed, resume fails and the error names the file.

Older attempt sessions may have neither a launch-metadata marker nor a sidecar. For these sessions, pi-subagents looks for the session file in the run records of the caller's project. If the run folder is missing, its record is unreadable, or the caller uses another project's run records, the lookup cannot identify the attempt and the tool may allow the resume. Do not resume such an old attempt.

Launch the agent again for follow-up work. The branches of the attempts stay for integration and inspection.

A [worktree child](#child-worktrees) resumes in its own worktree, on its child branch, in the same subfolder. `subagent_resume` takes the child's claim first. When the child's records folder exists, the child that ran last must be [proven stopped](#cleanup-and-the-leftover-sweep) by the identity it recorded in `child.json`. This holds for every case below, and a child that may still run fails the resume:

- If the folder still exists, the child continues there. The resume fails, naming the folder, when the folder is no longer on the child branch or its record does not match the session.
- If the folder was removed and the child branch exists, pi-subagents creates the folder again at the same path from the child branch. A leftover registration of the missing folder, locked or not, is removed first. It copies the `.worktreeinclude` files again, from the parent's current files.
- If the child branch is checked out in another worktree, the resume fails: `the child branch <branch> is checked out in the worktree <folder>; pi-subagents never forces Git to check a branch out twice, so switch that worktree to another branch first`.
- If the child branch was deleted and no handoff with changes was ever delivered for the child (pi-subagents deleted it as "no changes"), the child starts from a new launch snapshot, on a new branch with the same name. If a handoff with changes was delivered, the resume fails: `the child branch <branch> was deleted after this child handed back changes on it (an integrator deletes the branch to end the child); start a new launch for follow-up work`. It also fails when nothing shows which case holds: the worktree sidecar `<session file>.worktree` is missing, and no record without a capture exists.
- A session launched before child worktrees existed has no worktree record. It resumes in its old folder, even with `PI_SUBAGENT_WORKTREE=1`.

Each error from preparing the worktree starts with `Cannot resume the worktree child of session <session file>:`, and the claim is released. Before that step, a child worktree record in the session file that cannot be decoded fails the resume before anything changes: `Cannot resume session <session file>: its stored child worktree record is malformed, so the folder the child runs in and the branch it hands back are unknown. Nothing was changed.` A child that died before it recorded its identity can never be proven stopped, so it cannot be resumed:

```text
Cannot resume the worktree child of session <session file>: child 3f2a9c1d7e04 of the worktree <folder> is not proven stopped: it never recorded its process identity (<records folder>/child.json is missing)
```

The leftover sweep keeps such a folder as well. Recover it by hand: make sure that no process of the child runs, check the folder and save what you need, then run `git worktree unlock <folder>` and `git worktree remove <folder>`.

Right before the resumed child starts, pi-subagents removes the old `child.json`, so the folder counts as not proven stopped until the new child records its own identity. When the start provably failed, pi-subagents writes the old identity back and undoes what the resume made (a recreated folder, or a new snapshot with its branch and record), so you can resume again. When the start failed but the child may have started, the folder, the branch, and the records stay without an identity, and the error says so. If no child runs then, use the recovery by hand above.

The resumed run ends with a handoff that shows all runs and this run separately (see [The handoff](#the-handoff)).

The report-only restart of `timeout-warn-threshold` also runs in the same worktree. The parent keeps the claim through the restart and captures nothing in between. It restarts only when the interrupted child is proven stopped. Otherwise the restart fails with `The wrap-up restart was refused because the previous child is not proven stopped: <reason>.`, and the folder stays.

## Child output

The child's final assistant message is its output. If that message contains text but stops at the model's output token limit, the parent appends a note that the report may be incomplete. This note does not change the child's exit status.

If the caller's watcher sends SIGTERM because a child's final report stayed unchanged after its run settled, the result includes a watcher notice and `summarySource: "watcher-reaped"`. The report is preserved. This provenance does not change completion status or exit-code rules; it distinguishes watcher intervention from an unassisted exit.

For large output, let the child use Pi's `write` tool and mention the path in its final message.

### A child's cost in the parent's totals

On Pi 1.8.0 or later, the parent's footer cost and `/session` (totals and the per-model rows) include what its children spent. When a child's run ends and its result reaches the parent (an async report, a synchronous wait, an interactive pane that closes, a stopped, timed-out or cancelled run, a question that ends the run), the parent session gets one Pi usage entry per provider and model of that run, with `kind: "subagent"` and the child's launch name as `note`. Each holds what Pi counts in the child's own session for that run: its model replies, its usage entries (its cache refreshes and its own children's runs, so a whole subtree is counted once at each level), and the usage of its tool results, compactions and branch summaries, which Pi files under the `Tools/summaries` row. The child sums its own run as it goes, also a `no-session` child whose session stays in memory, and leaves only these numbers (no text) in a report file beside its session file that the parent names for each process it starts (`<session>.run-usage-<random id>`, passed as `PI_SUBAGENT_RUN_USAGE_FILE`). The child writes its report before it publishes an outcome (`subagent_done`, a question that ends the run), and the parent takes and deletes every report of the run when it stops watching. A resumed child adds only its new run, a run that fails to start counts nothing (an earlier process's report is never its), and a timed-out run and its wrap-up count as one run, also when the first process outlives a failed close and reports after its wrap-up. Each run is recorded once, also when it ends during a `/reload` ([ADR 0010](docs/adr/0010-parents-count-their-childrens-usage.md)). Usage entries are not model context and draw nothing in the chat; extensions get no event for them.

Not counted: [LLM-as-a-verifier](#llm-as-a-verifier) runs; a child killed before its first turn ended, and what a child spent after its last report when it was force-killed (SIGKILL); what a child spends after its outcome reached the parent (an `auto-exit: false` child that keeps running after `subagent_done`, a turn after a question that ended the run, a detached interactive child), which stays in a report file that the session's next resume removes; a run whose result never reaches this parent (it ended while the parent was not running); what a child does after the parent session ended and the child kept running (`parent-close-policy: continue`); and every child on Pi before 1.8.0, which has no usage entries.

## Observing children

A parent can see where each of its running children, and every member below them, is without asking them. The `subagent_status` tool is registered with the launching tools (`spawning` grants it, `deny-tools: subagent_status` removes it, orchestrator mode allows it) and only the model calls it. A member observes only its own descendants: its children, their children and deeper. The top-level session can read a grandchild's status and steps; a coordinator can read its own children and theirs. Anyone else (your parent, an ancestor, a sibling, a cousin, the top-level session, yourself) is refused with that rule and the list of members you can observe. A running [LLM-as-a-verifier](#llm-as-a-verifier) run is not observable either: it has no single session to show.

`who` takes a name or id like `subagent_message`'s `to` (see [Messaging anyone in the tree](#messaging-anyone-in-the-tree)): a member id, the run id a launch reported, a tree path such as `root/lead/fixer`, or a name when it is unique in the tree. An unknown or ambiguous address is refused with at most 20 members you can observe, your children first; a name that now points to another member than the one you last observed under it is refused with both candidates. Members below your children are found through the tree directory, so with `PI_SUBAGENT_DISABLE_MESSAGING=1` (no tree directory) or in a child whose launch passed none, only your running direct children are observable, by name or id.

| Call | Returns |
| --- | --- |
| `subagent_status({})` | One line per running member below you, at most 20, your direct children first and then the members below them by tree path: name, id, agent, tree path, state and its age, the current tool and its age, the count of its running background jobs (`1 job running`), context use, flags. |
| `subagent_status({ who })` | The summary of one member: its tree path, state and its age, the running call with its step number, its raw arguments (up to 2 KB) and the last 2 KB of its output with when its last output came, an interrupt in progress, its background jobs (below), total runtime, last activity, time since the last finished step, turns, steps and tool calls, context and thinking level, the last failure, one line of the last reply, flags, and the next calls to make. Tool calls count the calls its model made and the calls inside its codemode scripts (`nested`), never the calls a pi-subagents tool runs itself (the `bash` run that starts a `exec_command` job). Pi records the model and the thinking level as the first steps of a session: when it did, the step count names where the child's own steps start (`steps 37 (from step 3; the steps before it are model and thinking settings)`) and the next calls open that step. When the member has background jobs, the next calls include opening one and searching its log (`open: "j-3f2a", search: "<pattern>"`). |
| `subagent_status({ who, steps })` | One line per step of its active branch: `"120-140"`, `"-20"` (the last 20) or `"130-"` (from 130 on). Steps are numbered in file order over the whole session file, so a number is never reused; a call inside a codemode script has a sub-number such as `141.2` (at any depth, `141.2.1`). Each line names the step's availability (a call that has no result yet says `running` or `no result yet` once, as its outcome): `complete`, `running`, `no result yet`, `cut by Pi` (with Pi's full-output file when it saved one), `no output recorded` (every call inside a script: Pi keeps no results of those), `arguments omitted`, `nested record incomplete` (Pi's record says `complete: false`: a call was dropped after 256, an argument was omitted at Pi's 8 KiB per call or 32 KiB per script, or a call never finished; the record does not say which). A list that does not fit continues with `steps: "<next>-"`, inside a script's calls with a sub-number such as `steps: "141.57-"`. |
| `subagent_status({ who, search })`, `({ who, steps, search })` | The steps whose prompt, reply, tool arguments or tool output matches a JavaScript regular expression (`(?i)` first for any case; `^` and `$` match at line ends), with the first matching line; abandoned branches are included and marked. It searches the session only: when the member has background jobs, the result names them with the call that searches a job's log (`subagent_status({ who: "x", open: "j-3f2a", search: "<the same pattern>" })`). Thinking and images are never searched. A pattern has at most 1,000 characters. A search does about 50 ms of work per call, in slices of about 30 ms with a pause for other work between them, and a pattern is stopped after 50 ms on one 8 KB piece, which is then skipped; a search that stops early continues with `steps: "<step reached>-"` (a sub-number inside a script), and a cancelled call stops at its next slice. A step's text is searched in pieces of up to 8 KB (cut at line starts, a longer line in 8 KB windows), each with 1 KB of the text on each side, so `^`, `$`, `\b` and matches across lines and piece borders keep their meaning when they need no more than that 1 KB. A pattern that can reach further (a `*`, `+` or `{n}` quantifier, a lookaround, a backreference, or a pattern over 512 characters) can miss a match in a step that was split into pieces; the result then says a match may have been missed instead of saying that nothing matches. |
| `subagent_status({ who, open })` | One step as a line-numbered document, arguments first, then output: its head and tail (about 4 KB) with the cut marked, images as `[image, 1.2 MB, png]`, control characters escaped. An abandoned step says so. `cursor` from a result reads on from there in pages of up to 16 KB, also inside a line longer than a page. With `search` (and `context` lines) it shows the matching lines, and a match in a long line as a window with its own cursor. |
| `subagent_status({ who, open: "j-3f2a" })` | One of the member's background jobs (`"job j-3f2a"` works too) as a line-numbered document: its command, then its whole log, read from the job's log file in bounded windows, never whole (a 64 MiB log opens in milliseconds). Paged and capped like an opened step: head and tail first (the tail's lines carry no number: the log is not counted from its start), then `cursor`; a head-and-tail page with a cut also names the call that searches the log instead of paging it; a long command is paged like the log, within the page's size. `search` and `context` look through the command's lines and then the log (never the `command:` and `output:` labels), the log in steps of the call's search time, with a cursor that reads on; a context line that is too long is cut and marked, and a context line beyond one that is longer than the search reads (256 KB) is named in a note instead. A job cursor names the log's file, its first 4 KiB, the 4 KiB before the cursor and the log's size: append-only growth keeps it, while a cut at 64 MiB, a replaced log, a log that shrank or one rewritten in those bytes refuses it with the call that starts over. The header line names the job's state, its log file and the log's size; a log that is gone (removed when its top-level session ended, or by the 256 MiB cap), cut at 64 MiB, or that cannot be read (`log unavailable: it is a symbolic link`, `… a folder`, `permission denied`) says so. Only jobs the member's state file lists can be opened, and only from the member's own job-log folder, `<temp>/pi-jobs-<uid>/<a top-level session folder>/<its session file's name>/<job id>-<16 hex digits>.log` (or the folder of the session id that the member's session file header names; or, for a member that outlived its top-level session, its own session folder `<temp>/pi-jobs-<uid>/<first 8 characters of its session id>-<6 hex>/`), opened without following a link, as one regular file with no second hard link that the path still reaches through real folders after the open. |
| `subagent_status({ who, export: true })` | The path of a new filtered export of the child's session. The export itself is not returned. |

In Pi's TUI the operator sees a shorter view drawn from the result's `details`, which the model never receives: `▸ Status <name>` with the view as a dim hint (`· steps -5`, `· search /fail/i`, `· open #6`), `⏵` running (also an idle child with a running job), `✓` ok and `✗` failed, `·` when the state is stale, exited without a recorded outcome or unknown (a dead child's tool reads `last known`, also when its member record says it ended while the pid in its state file probes alive, since pids are reused; an earlier failure that the child recovered from reads `last failure`, not `✗`), labelled times (`bash running 12m 0s`, `last output 11m 0s ago`, `14m 0s total`), commands highlighted as bash, codemode scripts as JavaScript and read files by their language, and at most 10 rows per block at the terminal's width until Ctrl+O (for a summary, the whole block: running call, job rows, their output and the facts together, with one expand hint that counts the rows Ctrl+O adds at that width and takes its own wrapped height; a job entry is shown whole or left out, never cut in half; a call without arguments draws no row), which shows the opened step as the agent's first page has it: its head and tail, every argument (a path cut in the header line in full below it, a write's content as code), nested errors, and a marker where the page cuts, with the page's notes and its next-page call, which reads on from that cut. A collapsed block highlights only the rows it shows. A summary lists the member's background jobs as rows after the running call, a job with a title as `exec_command`'s list draws it (`⏵ Production build (j-3f2a)  running 112m 0s · last output 3s ago`, its whole title and its command after Ctrl+O, which the collapsed block's one hint counts) and one without as before (`⏵ job j-3f2a  npm run build  running 112m 0s · last output 3s ago`), with as many of the last lines of a running job's output as the block's 10 rows leave room for until Ctrl+O, which shows the whole 2 KB tail of the state file; a tail cut from a longer log starts at a line start, after a `… (earlier output cut)` row. A collapsed opened job's note names the call that searches its log beside "open it in pages"; an opened job (`· open job j-3f2a`) shows its command as bash and the end of its log, headed by its title when it has one, the id being in the call's header (`Production build of the web bundle  ⏵ running 2m 0s · 25 lines`, the command below). Control characters in any text from a child or from the call's arguments are shown escaped. Durations in the model's text carry the same labels (`state: running tools since 13m 51s ago`, `running: 8 bash · call running 12m 0s`, `total runtime 14m 0s`).

The runtime computes every view, with no model call, from two sources: a state file the child's runtime writes beside its session file (`<session file>.state`), and the child's session file. The child writes the state file on lifecycle and tool events (no heartbeat), at most twice a second. It holds the generation (new on a reload or a resume), the state and since when, the running tool calls with their start times, raw arguments up to 2 KB, the last 2 KB of their output and the time of the last output update (every update counts: a tail that looks the same can still be new output) (calls nested inside a codemode script included), counts, the last failure, the run of identical calls that ends with the latest call, context use, the thinking level, and the last reply lines. Thinking never appears.

It also lists the child's [background jobs](#long-commands-while-a-child-can-ask-exec_command): every running job and the last 5 finished ones, each with its id, its title, its command (raw, up to 2 KB), its state, start and end time, exit code or signal, the last 2 KB of its log and when the log last grew, and its log path. A job's start and end are written when they happen; its output is noticed by the log size check that already runs every 100 ms while the job's process group exists, and written at the state file's usual rate, never by a timer of its own. The summary shows them after the running call:

```
background jobs (1 running, 2 finished):
⏵ job j-3f2a (Production build): npm run build · running 112m 0s · last output 3s ago
  | compiling 6
✓ job j-2b1c npm test · exited 0 after 4m · ended 10m 0s ago
✗ job j-1a0d npm run lint · exited 1 after 12s · ended 1m 0s ago
```

a job with a title is named `job <id> (<title>):`, followed by its command, and a job without one (from a child that ran before titles existed) as `job <id>` and its command; with up to the last 5 output lines of each running job (a tail cut from a longer log shows `… (earlier output cut)` instead of its first, partial line); a job that ended otherwise says `stopped after …`, `timed out after …`, `ended by SIGKILL after …` or `failed: …` (the child's state file does not say whether a failed job had started, so this view does not either). An idle child with a running job says so in its state line (`state: idle since 5m 0s ago · 1 background job still running`) and in the TUI headline (`idle 5m 0s · 1 job running`; the rows below name each job). An opened job names its title after its id (`builder [a1b2] job j-3f2a (Production build of the web bundle) · running 2m 0s · …`). A title in the state file that a start would refuse, or a blank one, is dropped when the parent reads it, and the parent's text keeps a title whole. The jobs of a child whose process is gone are headed `background jobs (last known):`. A job's new output or its end counts as progress for the unchanged rule below. A `no-session` child writes no transcript, so its step lists, searches, opened steps and exports are not available; its summary and its background jobs (`open: "j-3f2a"`, read from its job logs) are. The parent keeps an index of each observed session file in memory and reads only the lines added since the last call; it reads the whole file again when the file shrank or its first bytes changed. A missing or unreadable state file reads as "state unknown"; a state file from an earlier run, or from a process that ended without recording its exit, reads as "stale". A member below your children is found from its member record in the tree directory; its state file sits beside the session path its launch named (next to its inbox), also for a `no-session` member. When its record says it has ended, or names a process that is gone, the digest says `state: exited` with the last known facts of its state file. The roster lists running members only; an ended member can still be read by its id or path.

A digest of a member below your children says `alerts: none for you: needs-attention alerts about <name> go only to its parent, <parent>.`: only the direct parent's runtime sends [needs-attention alerts](#stuck-signs-and-needs-attention-alerts).

The output sits under a runtime header as data, not as instructions. Limits:

- The same view of one member returns "unchanged since T" while its progress (state, running calls and their last output time, counts, generation, last failure, interrupt, background jobs and their last output time) and, for lists and opened steps, its session file size stay the same, whatever address named it. The third unchanged call for one target in one turn returns an error that ends the turn: a child's result arrives by itself, so polling buys nothing.
- Every result, errors and refusals included, sits under the runtime header and counts. Calls that run in parallel are answered one after the other, so they never spend the same remainder twice; a view that would not fit in what is left is refused with its size. One call returns at most 50 KB, and observation returns at most 100 KB per run of yours (from your run's start until it settles), descendants at every depth included. After that, each call in the run returns only the roster with a note that the cap resets with your next run, and the third call in one turn that finds the roster unchanged ends the turn, whatever member the call names.
- One call is one view. Any other combination of arguments, and the old `detail` and `limit` arguments, return an error that lists the valid forms. To stop a stuck call and give new direction, message the child with `kind: "interrupt"`.

Observation shows tool arguments, and an export holds tool arguments and results; both can contain secrets (tokens in a command line, for example). This stays within the same-user boundary: every session in the tree runs as the same user, and the parent can already read the child's session file. The checks on a job log (its folder, no link, one regular file, its cursor's identity) keep a child from pointing its parent at another file by mistake; they do not stop a process of the same user that swaps the child's folders after the check or rewrites a log's middle, since such a process can write anything into the child's log anyway.

Set `PI_SUBAGENT_DISABLE_OBSERVATION=1` to turn observation off: the parent registers no `subagent_status` and children write no state file. Children inherit it, so setting it on the top-level session turns off the whole tree.

### Stuck signs and needs-attention alerts

The flags of a roster line and of a status digest include stuck signs. They are facts, not verdicts:

| Sign | Shown when |
| --- | --- |
| `repeated 3x: read` | The child made the same call (same tool, same full arguments) with the same result (its complete content, images included) 3 or more times in a row. |
| `failing 3x: flaky_probe` | The same call failed 3 or more times in a row, whatever the error text. |
| `no activity 1m 5s` | The child is in a run, no tool call is open, and it has shown no activity for more than 60 s. The limit is 2x, 5x and 10x for `medium`, `high` and `xhigh` (or `max`) thinking. |
| `context 92%` | Context use is at 90% or more. |

An open tool call's age is information only: it shows with the call, never as a sign, because a codemode script or a sync wait on the child's own children is open for long. The counters count only the child's own top-level calls. A call nested inside a codemode script, a codemode script itself (or any call that ran nested calls), and calls to the pi-subagents tools never count, and they end a run of identical calls. A message the runtime shows the child, and a run such a message starts, neither counts nor resets anything.

When a running child makes the same call with the same result 5 times in a row, or the same call fails 4 times in a row, its parent gets one `subagent_attention` message: which call, the last error, and the options (message the child once with `subagent_message`, stop it with `subagent_kill` and `subagent_resume` it with guidance, or tell your own parent or the user). Nothing is stopped automatically.

- Only the direct parent's runtime sends it, from the child's state file, while the child is in a run. A child that finished or failed sends its result instead, which no alert ever replaces.
- The parent reads its children's state files when one of them changes (a file watch on each child's session folder, which follows a folder that is renamed away and made again; a folder above it that is replaced is noticed at the widget's next time-label redraw or the parent's next pass, so a parent without the widget, such as a print parent, notices it only at its next pass), when a child starts or ends, when its own run ends, and when a print or JSON parent starts waiting for its children (the durable turn); it does not poll while nothing changes. A folder that cannot be watched yet, a silent call whose count runs (see below), and a parent busy outside a run (a compaction) are checked every 2 seconds instead.
- One alert per child, generation and reason. At most 8 per task, counted in `<session file>.task-budget`; the 8th says it is the last. An alert the budget holds back goes out in the next task if the child is still stuck.
- A child whose result the parent waits for (a sync launch, or a wait) is not alerted on until the wait ends: the parent cannot act before the result arrives.
- The alert wakes an idle parent: it starts a run with the alert as its input. A parent in a run gets it when the run would end: the run continues once to read it, with every alert due by then. A run that ended in an error records it without continuing.
- After the user stopped the parent's run with Escape, or with `/compact` typed while the model streams, the alert is recorded without starting a turn, until the next run or another session. A `/reload` keeps that stop, also one made while the stopped run is still ending: no alert starts a turn before the run has ended.
- An alert never waits in Pi's message queue, which Escape clears, so no abort loses or repeats one. It is charged when Pi records it or starts a run with it. An alert not sent when the session closes stays with the child: the next session gets it if the child still needs attention.
- Alerts come with `subagent_status`: `deny-tools: subagent_status` or `PI_SUBAGENT_DISABLE_OBSERVATION=1` turns them off too.

#### Idle alerts: no activity inside a call

A child with no time limit that hangs silently inside a tool call never reports. The parent's runtime notices instead: when a running child shows no activity for 10 minutes while one of its own top-level calls runs, the parent gets a `subagent_attention` message with reason `idle`: the call, how long it ran, its last output lines, when the next alert for it comes, and the options (interrupt it with `subagent_message` and `kind: "interrupt"` when the parent has that tool, otherwise stop it with `subagent_kill` and `subagent_resume` it; or do nothing and let its result arrive). Nothing is stopped.

- Activity is anything the child records: each tool start and end, nested calls inside a codemode script included, each new line of output, each model message. Any activity restarts the count.
- Only a top-level call the child's model made is watched. A call nested in a script only counts as activity. The pi-subagents tools (`subagent`, `subagent_resume`, `subagent_wait_answer`, `subagent_message`, `subagent_status`, `subagent_kill`, `subagent_done`, `exec_command`) and `ask_user` are never watched, also when a script calls them; a background job never alerts while the child works, only a child parked on its jobs does (below).
- A `bash` timeout (`timeout` in seconds) or codemode timeout (`timeout_ms` in milliseconds) limits how long the call can run. The alert names that timeout, but it does not change the silence needed for an alert.
- The parent counts the silence itself, every 2 seconds while a child has a watched call running, adding at most 4 seconds per count, so a machine sleep, a clock change or a busy parent never fires it. It counts while the parent is in a run too, and a `/reload` keeps the count. Only a running parent session watches its children: a child that keeps running after its parent exited (`parent-close-policy: continue`) is not watched by anyone.
- If the call stays silent, its parent gets up to two follow-ups, each after 3 times the silence of the one before: 10, 30 and 90 minutes by default, then none. The follow-ups scale from the agent's `idle-alert` field or, if unset, `PI_SUBAGENT_IDLE_ALERT`. Activity restarts the silence count but not the step: after the first alert, the same call alerts again only after 30 minutes of silence. A silence held back past several steps (by a synchronous wait, say) sends one alert, for the latest step reached.
- The alert shows the silence in whole minutes, never less than the limit or follow-up step it crossed (with a 90 s limit, the first follow-up reads `4m30s`): a count that passes the limit a second late still reads `no activity 10m`, and an alert delivered later, such as after the parent's run ends, shows the longer silence (`25m`).
- At most 3 alerts per child, generation and command: the same quiet command run again in the same child run continues from its last step. At most 4 idle alerts per task, follow-ups included, counted apart from the 8 loop alerts. A follow-up never takes the last of the 4: it is kept for a call that has not had an alert, so a child that starts hanging later in the task still gets its first one. An alert names the next one only while a follow-up can still come, and says so when none will. Delivery follows the rules above: direct parent only, it wakes an idle parent, it is recorded without a turn after Escape.
- The limit is `PI_SUBAGENT_IDLE_ALERT` in the parent's environment (whole seconds; `0` in any spelling such as `00`, or `off`, turns it off; children inherit it for their own children), or the agent's `idle-alert` field, which wins. An invalid `PI_SUBAGENT_IDLE_ALERT` turns these alerts off for children without their own field, and the parent's session says so at its start.
- Quiet is not proof of a hang: builds, downloads and output into a pipe can be silent, and a command that prints forever (`tail -f`, a watcher, a dev server) never alerts. A call waiting in a permission dialog counts as silent, and the alert says when the child runs in a visible terminal where a person may be answering it.
- A parent that waits synchronously for a child (`async: false`, a blocking batch, a launch forced synchronous in rpc mode or with `PI_SUBAGENT_DISABLE_DURABLE_TURN=1`, a synchronous `subagent_resume`) gets no idle alert about it until the wait ends. Give such a child a `timeout` or `idle-timeout` instead.

#### Parked alerts: a child that waits for its background jobs

A child that ends its turn while one of its `exec_command` jobs still runs is parked: a background child stays in its held run (the durable turn) and a pane child with auto-exit does not exit until every job ended, so its result does not reach the parent meanwhile. Its parent gets a `subagent_attention` message with reason `parked`: that the child finished its turn and waits for its jobs, each running job (its title, command, how long it ran, when it last printed and its last lines, copied as data; it says when no output was recorded, when the last lines are not available, or when the time of the last output is unknown), when the next alert comes, and the options (wake it with `subagent_message` and `kind: "request"`, which continues the held run, to stop the job and report; stop it with `subagent_kill` and `subagent_resume` it; or do nothing and let its result arrive after its jobs). `subagent_status({ who, open: "<job id>" })` reads a job's log. Nothing is stopped.

- Parked means: a direct child whose state is idle, whose process is alive, and whose state file lists at least one running job. A background child counts, and a pane child only with auto-exit: a pane child without it waits for a person anyway. The alert says when the child runs in a visible terminal. For a top-level session’s own jobs, see [Own-job alerts](#own-job-alerts-a-top-level-session-parked-on-its-own-jobs).
- The count is how long the child has been parked, counted as for a silent call (every 2 seconds, at most 4 seconds per count). Job output does not restart it: a server or a watcher is quiet or prints by design. Any turn of the child does.
- The steps are the child's idle-alert limit (`idle-alert` field or `PI_SUBAGENT_IDLE_ALERT`, 10 minutes by default), then 3 and 9 times that: 10, 30 and 90 minutes parked. Off when that limit is off.
- A background job's `timeout` controls when the job stops, not when the parent gets an alert. Even with a three-hour timeout, the first alert comes after 10 minutes parked by default. Activity restarts the count but keeps the first alert's limit for the follow-ups it announced.
- One chain of steps per child and child run (generation): a child that takes a turn and parks again, also with a new job, continues from its last step.
- Parked alerts share the 4 idle alerts per task with silent calls, and the last of the 4 is kept for a call or child that has not had one. Delivery follows the rules above: direct parent only, it wakes an idle parent, it is recorded without a turn after Escape, and none comes while the parent waits synchronously for the child.

#### Own-job alerts: a top-level session parked on its own jobs

A top-level session (never a subagent: its parent is alerted instead, above) whose turn has ended while at least one of its own `exec_command` jobs runs is woken only by a job's exit message, which a hung job never sends. When it stays parked that way, it alerts itself with a `subagent_attention` message with reason `own-jobs`: that it finished its turn and waits for its own jobs, each running job (title, command, how long it ran, output facts as above, copied as data), when the next alert comes, and the options (`exec_command` `status` to look, `stop` for a job that is not needed or hangs, which in a held print run lets the run end once no job and no subagent is left; or keep waiting for a server, a watcher or a long build). Every top-level session does this, the TUI included: the runtime cannot tell an attended terminal from an unattended one.

- Parked means: the session is not in a run (an idle TUI), or its print or JSON run is held in the durable turn, and at least one of its own jobs runs whose end is not under way (a job whose command exited or whose stop was asked has its exit message due and is left out; the running jobs are read again right before delivery). A session whose operator's own `!` or `!!` command still runs is not parked, and no alert wakes it until the command ends (Pi records its result then); a command that records no result, because its shell failed to start or another extension took it over, holds alerts only until the operator's next prompt.
- The count, the steps (the limit, then 3 and 9 times it), the same timing with or without a job `timeout`, the pinned first limit and the shared 4 idle alerts per task are those of parked children. A stretch that was not parked, such as a compaction, restarts the count. Between user prompts, session activity restarts the count but not the step: a run starting or ending, a message, a key the operator presses in the terminal (typing a prompt not yet sent), or the end of a `!` command; job output does not. A new user prompt resets the steps, the pinned limit and the task budget. When the last job ends or starts shutting down, the next batch starts at the first step with a fresh limit, but still shares the task’s remaining alerts. Overlapping jobs keep the same schedule. A `/reload` keeps the schedule for ongoing jobs.
- The limit is `PI_SUBAGENT_IDLE_ALERT` in the session's own environment (`0` or `off` turns it off; an invalid value turns it off, and the session says so at its start).
- Delivery as above: it starts a turn of an idle session, continues a held print run, is recorded without a turn after Escape, and never waits in Pi's queue.
- A session without the alert pipeline gets none: with `PI_SUBAGENT_DISABLE_OBSERVATION=1`, or without `subagent` and `subagent_status`.

### Transcript export

`export: true` writes the child's session as a filtered file and returns its path, for when a long read should go to a reader subagent. The file is JSON lines: a header line (the child, its session file and working folder, counts of what was left out), then one record per step along the child's active branch, oldest first: prompts, reply text, tool calls with their arguments, tool results with their error flag and full size, messages extensions added, compactions, branch summaries, model and thinking level changes, context edits. Left out: abandoned branches, thinking blocks (dropped by block type), the system prompt and tool declarations (system messages, and the checkpoint a compaction stores), and extension state. A tool result, or a string argument of a tool call, over 4 KiB keeps its first and last 2 KiB around a `[… N bytes cut by the transcript export …]` marker. Secrets are not removed: the same-user boundary below applies. A `no-session` child has no transcript to export.

Exports are written to `<cache folder>/projects/<project>/transcript-exports/<observer session id>/<child name>-<child id>-<time>-<random>.jsonl` (see [Where pi-subagents keeps its files](#where-pi-subagents-keeps-its-files)), with mode 0600 in a 0700 folder. Each call writes a new file, so a file never changes while someone reads it. The observer's exports are removed when its session ends (quit, `/new`, `/resume`, `/fork`; not `/reload`). Each export and each session end also removes the project's exports older than 24 hours, then the oldest finished ones until all finished exports of the project fit in 64 MiB, so the files of a session that crashed do not stay. An export larger than 64 MiB (user and reply text is not cut) is not written: the call reports its size and the limit. Other sessions export at the same time, so this cleanup leaves files still being written (a temporary file left by a crash goes after 24 hours) and the folders of other sessions, even empty ones. Only export files in that folder are removed: the `no-session` cleanup (which removes a `no-session` child's temporary session file) and the leftover worktree sweep never touch exports, and exports cleanup never touches their files. An export counts against the observation budget only by the size of the returned text.

The tool result tells the caller to hand a large export and one question to a throwaway reader subagent instead of reading it itself.

## Child tools and extensions

`extensions`, `tools`, and `deny-tools` shape the Pi capabilities available to the child model. They are not a sandbox for untrusted code. Loaded extensions still execute with the child process permissions, and freeform `flags` can override generated CLI arguments. Use OS or container isolation for hard security boundaries.

Children load all extensions by default. Omit `extensions` or set `extensions: all` for the default Pi extension set.

Set `extensions: none` to launch with no normal extensions. `pi-subagents` still injects its mandatory internal helper so child lifecycle and result delivery continue to work.

Set a comma-separated allowlist when you want a smaller child environment.

```md
---
name: reviewer
extensions: .pi/extensions/safe-tools.ts, npm:@foo/bar
---
```

When `extensions` is `none` or an allowlist, Pi launches the child with `--no-extensions`, injects the subagent protocol helper, then loads the allowlisted extensions. For a child allowed to spawn, it also adds pi-subagents if the list does not already supply it. For npm entries, the package name must match exactly: `npm:pi-subagents-extra` stays on the list and does not replace `npm:pi-subagents`.

`--no-extensions` also turns off the built-in extensions of Pi that provide `codemode`, `tool_search`, and MCP support. You can list the ones that a child needs as `builtin:codemode`, `builtin:tool-search`, or `builtin:mcp`. In most cases pi-subagents adds them for you (see [Implied built-in extensions](#implied-built-in-extensions)). With `builtin:mcp`, the child connects to every enabled server in `mcp.json`. It turns on `codemode` or `tool_search` for the servers that need them only when that built-in also loads.

#### Implied built-in extensions

If `extensions:` is `none` or an allowlist, you only have to name a built-in tool in `tools:`. pi-subagents then adds the matching `builtin:` entry after your list. Only the exact names in the table add a built-in. pi-subagents reads the `tools:` value that the child launches with, after `deny-tools` removes its names and patterns. Like Pi, `deny-tools` accepts `*` patterns.

| `tools:` entry (in an allowlist, or as `+name`) | Adds to `extensions:` |
| --- | --- |
| `codemode` | `builtin:codemode` |
| `tool_search` | `builtin:tool-search` |
| Any entry that starts with `mcp__`, or `list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource` | `builtin:mcp` |

- `codemode` or `tool_search` alone does not add `builtin:mcp`. If you narrow `extensions:`, an `mcp__` entry is what opts in to MCP. To call MCP tools from codemode, list both, for example `tools: read, codemode, mcp__*`.
- A `*` pattern never adds a built-in. This includes `code*`, `tool_*`, `*_mcp_resource*`, and a bare `*`. Pi still applies the pattern in `--tools`. The child loads the built-in only if `extensions:` lists it or `tools:` also names the tool exactly. A bare `*` (all tools) therefore does not load every built-in extension.
- In `+name`/`-name` form, an entry that is added and then removed (`+codemode, -codemode`) adds nothing.
- pi-subagents keeps the entries that you list yourself, also when `deny-tools` removes their tools. It never lists a built-in twice.
- `all`, `none`, and an omitted `tools:` add nothing. If `extensions:` is omitted or `all`, nothing changes, because Pi already loads the built-ins.
- pi-subagents expands the list once, when it launches the child, and saves it with the session. `subagent_resume` and the timeout wrap-up use the saved list. A later edit to the agent file therefore does not change a running or resumed child. A session that was launched without implied built-ins resumes without them.
- If a session has no launch metadata and no saved extension list, `subagent_resume` starts the child with `--no-extensions`. That child also loses the built-ins. This is a known gap.
- If a listed extension registers the same tool or command as a built-in, Pi skips the built-in. Pi then prints a warning such as ``Extension … registers tool `codemode`, so built-in extension `codemode` was not loaded``, and the tool of the listed extension runs. This is the replacement rule of Pi, and pi-subagents keeps it. If two ordinary extensions register the same tool, both load. Pi reports a conflict, and the extension that loaded first wins.

pi-subagents adds implied built-ins only when two conditions are true, because the rules above are the rules of Pi 1.0.4 and later. Earlier versions of Pi removed all MCP tools when `--tools` was set.

The first condition is that the running Pi is 1.0.4 or later. A prerelease of 1.0.4 counts as older. If pi-subagents cannot read the version, the launch stops with an error that names the value.

The second condition is that the child runs the same Pi as the parent. `PI_SUBAGENT_PI_COMMAND` must be unset, and the child must not fall back to the `pi` on `PATH`. pi-subagents cannot know the version of a wrapper or of the `pi` on `PATH`.

If a condition is false, the launch arguments stay exactly as the agent file gives them. If you use a wrapper, list the `builtin:codemode`, `builtin:tool-search`, and `builtin:mcp` entries that you need in `extensions:` yourself.

#### MCP servers still start

A narrowed `tools:` list does not stop MCP servers. A child that loads the built-in MCP support of Pi connects to every enabled server in `mcp.json`. This happens even when its `tools:` list cannot reach those servers. The child loads MCP support with `extensions: all` (the default) and with `builtin:mcp`.

If an agent needs no MCP servers, add `flags: --no-mcp` to it. pi-subagents does not add `--no-mcp` for you, because the agent file does not show whether the child needs MCP. First, a custom tool or a replacement for a core tool can call MCP tools without `codemode` or `tool_search`. Second, `flags:` can widen `tools:` after pi-subagents generates the tool list. With `--no-mcp`, `builtin:mcp` loads nothing. A replacement MCP extension such as pi-mcp-adapter still loads.

For an unversioned `npm:` source that is already configured and installed in the child's effective Pi settings, pi-subagents reuses Pi's managed package directory instead of creating a second temporary CLI installation. Exactly matching configured Git sources are reused too, including the same explicit ref when one is present. Resolution uses Pi's settings and package APIs, so it respects the child's Pi config root and configured `npmCommand` such as Bun. Unconfigured, filtered, explicitly versioned, and tagged npm sources retain Pi's normal temporary `-e` behavior; Git sources that do not exactly match the configured source do the same. Project-installed packages are reused only when the child's final approval flags trust the project.

Local paths stay paths. Package and remote sources keep their normal prefixes when managed reuse does not apply:

```md
---
name: reviewer
extensions: ./extensions/local.ts, npm:@foo/bar, git:github.com/user/repo
---
```

### Child skills

`skills` controls which skills the child Pi process can use.

```md
---
name: reviewer
skills: all
---
```

`skills: all` is the default. Pi keeps its normal skill discovery: project skills, global skills, settings, packages, and extension-provided skills.

```md
---
name: reviewer
skills: none
---
```

`skills: none` launches the child with `--no-skills`. The child has no discovered skills, and `inject-skills` is not allowed.

```md
---
name: reviewer
skills: pua,torpathy
---
```

A comma-separated list is an allowlist. `pi-subagents` resolves each name through Pi's resource loader, then launches the child with `--no-skills --skill <resolved-path> ...`. Only those named skills are available.

Entries in the list may carry a visibility annotation:

```md
---
name: worker
skills: context7=auto, torpathy=manual, tdd
---
```

- `=auto` advertises the skill in this child's `<available_skills>` prompt block even when its SKILL.md sets `disable-model-invocation: true`.
- `=manual` hides the skill from this child's prompt only, but it can still be invoked manually.
- A plain name selects the skill without overriding its visibility. `all`, `none` and `@project` cannot carry annotations.

An agent annotation wins. For unannotated skills, a helper that loads pi-token-burden uses the user's global Manual or Auto choice from `~/.pi/agent/pi-token-burden.json`. pi-token-burden applies that choice at run time, without changing SKILL.md. If there is no global choice, the skill's SKILL.md frontmatter decides.

A helper without pi-token-burden uses SKILL.md for every unannotated skill. For example, `scout`, `translator` and `interface-reviewer` restrict their skills to `@project` or explicit names, so they do not advertise unrelated global skills. A helper with a broader list, such as `skills: all`, can advertise skills the user marked Manual in pi-token-burden.

Bad values (`=banana`) and conflicting annotations for one skill fail at launch with a clear error.

Visibility is applied at turn time: the runtime corrects the child's loaded skill list in place, and Pi renders the skills block from the corrected list (Pi 0.86 and later). Since Pi 1.0.4, Pi chooses the instruction line from the child's declared tools, so a child whose `read` tool is hidden behind codemode is not told to use `read`. Extensions that rebuild a skills section from the structured skill list (tool adapters that replace Pi's native tools, for example) inherit the correction too. With Pi 0.85, the runtime swaps the rendered `<available_skills>` section instead. No SKILL.md file is ever written or modified. Annotations require the allowlist form; an agent with `skills: all` has nowhere to put one.

#### Project skills: `@project`

`@project` in the list stands for every project-scope skill Pi discovers for the child:

```md
---
name: worker
skills: torpathy, @project
---
```

The child gets `torpathy` plus the project's skills, each skill once, even when a named skill is also a project skill. A named skill keeps its place and its source: for a child without project trust, a project skill of the same name does not replace it. The selector reads project skill folders: `.pi/skills/` and `.agents/skills/`. It does not include skills from project settings or project packages. Global skills, settings and packages in the agent config root, and skills of extensions listed in `extensions` are not project scope; name them to include them.

- **Fresh per launch.** The selector expands when the child launches, and again when it resumes, so a skill added to the project since the agent was written, or since the last launch, is included. The session records `@project`, not the expanded list.
- **Project trust.** Keep `@project` and remove `--approve` if the child needs only the project's skills. The selector does not grant trust to project settings or extensions. Skill text can still instruct the child to use its tools.
- **No match.** `skills: @project` in a project without project skills starts the child with no skills (`--no-skills`).
- **Worktree children.** The selector expands in the source folder, the folder the child would run in without a worktree, so gitignored `.pi/skills/` and `.agents/skills/` folders that exist only in your checkout still reach the child. A skill that exists only in another child's worktree (a sibling) is not found until you integrate that child's handoff into the source checkout. A worktree child that launches its own children is their source: they see the project skills in its worktree, where ignored folders exist only when [`.worktreeinclude`](#worktreeinclude) copies them.
- **Visibility and injection.** Annotations on named entries apply after expansion (`review=manual, @project`), and `inject-skills` may name any skill the selector made available. `@project` itself takes no annotation, `inject-skills: @project` fails at launch (name each skill to inject), and so do an unknown selector such as `@user` and a list that mixes `@project` with `all` or `none`.
- **Strict names.** A named skill that does not exist still fails the launch, also next to `@project`. Planning reads installed packages from disk. It does not install missing packages or run `npm root -g` to find legacy global installs. Install the package in Pi's agent configuration folder before naming one of its skills.

`skills` and `inject-skills` resolve names from the same places the child's Pi sees skills, by the child's project trust (`trust-project`, or `--approve` in `flags`). The project's entries below count only for a child that trusts the project; for any other child, a project skill is reachable only through `@project`. Planning reads already installed packages from disk and never runs the project's `npmCommand`.

- `.pi/skills/`
- `.agents/skills/`
- global skill directories
- settings and package resources
- skills bundled by extension packages listed in `extensions`

Package skill example:

```json
{
  "name": "my-pi-package",
  "pi": {
    "extensions": ["./extensions"],
    "skills": ["./skills"]
  }
}
```

An agent can allowlist a skill from that package by loading the package and naming the skill:

```md
---
name: reviewer
extensions: ./path/to/my-pi-package
skills: packaged-reviewer
---
```

`inject-skills` controls which available skills start inside the child task context.

```md
---
name: reviewer
skills: pua,torpathy
inject-skills: torpathy
---
```

`inject-skills` reads the selected `SKILL.md` files, strips frontmatter, and prepends `<skill>` blocks to the child task artifact. Multiple injected skills appear in order before the task. The child gets one startup task, so it cannot answer between injected skills and the task.

Injected skills must be available under `skills`. These fail before launch:

```md
skills: none
inject-skills: pua
```

```md
skills: pua
inject-skills: torpathy
```

By default, injected skills use Pi's native skill shape:

```xml
<skill name="pua">
References are relative to /path/to/pua.

...skill body...
</skill>
```

If [`pi-better-skills`](https://github.com/edxeth/pi-better-skills) is loaded for the child, injected skills use its path-context shape:

```xml
<skill name="pua">
<skill_context>
  <skill_dir>/path/to/pua</skill_dir>
  <workspace_dir>/path/to/workspace</workspace_dir>

  <path_policy>
    Relative file references in this SKILL.md normally resolve from skill_dir when they exist there.
    Plain workspace commands like git status and bun test usually run in the workspace unless instructed otherwise.
    Use $PI_SKILL_DIR/path for explicit bundled skill files.
    Use $PI_WORKSPACE/path for explicit workspace/project files.
  </path_policy>
</skill_context>

...skill body...
</skill>
```

Load `pi-better-skills` like any other child extension:

```md
---
name: researcher
extensions: git:github.com/edxeth/pi-better-skills
skills: deep-research
inject-skills: deep-research
---
```

The `tools` field has four forms:

- Omitted or `all`: Pi's default active tool set (the `defaultTools` setting), plus every tool the loaded extensions register as active. If an MCP server needs `codemode` or `tool_search`, Pi turns that tool on automatically.
- `none`: no built-in tools. Extension and custom tools stay unless you deny them. Codemode can still reach MCP tools when the child loads MCP support.
- An allowlist such as `read, bash, codemode, mcp__docs__*`: names and `*` patterns. Pi then does not register any other tool, so a tool that composes other tools can only reach the ones on the list. Pi-subagents adds the required child protocol tools. MCP tools stay registered unless an entry starts with `mcp__`, but only `codemode` or `tool_search` can reach them. If `extensions:` is `none` or an allowlist, pi-subagents adds the matching built-in extension (see [Implied built-in extensions](#implied-built-in-extensions)).
- Only `+name`/`-name` entries such as `+codemode, -write`: changes Pi's default selection and keeps every extension tool. A list that mixes plain names with `+`/`-` entries fails at launch, because Pi rejects it.

Omit `tools` when the `extensions` list already decides what the child can do. An allowlist must name every tool an extension composes inside its own tools. For example, the Code and Notebook modes of pi-codex-conversion run `exec_command`, `write_stdin`, `apply_patch`, and `view_image` inside `exec`, so an allowlist with only `exec, wait, notebook` leaves those modes without shell, patch, or image tools.

Pi-subagents registers its own tools (`subagent`, `subagent_resume`, `subagent_kill`, `subagent_message`, `subagent_wait_answer`, `subagent_status`, `subagent_done`) as `model-only`. They stay declared to the model when codemode's `only` mode or an adapter's `exec` tool hides the other tools, and scripts cannot call them, because their turn and delivery rules apply only to direct calls. `exec_command` is the exception: it has no turn contract, so it keeps Pi's default exposure, and a codemode script may call it; under codemode's `only` mode it is hidden from the model like `bash` and reached from scripts.

Pi silently ignores `--tools` names that are not registered by a built-in or a loaded extension. That means a typo (for example `tools: read,edti`) leaves the child silently without `edit`. pi-subagents surfaces a non-blocking warning in the subagent result when a name is within one edit of a built-in (`edti`→`edit`, `raed`→`read`); the launch still proceeds, because a near-miss name can be a legitimate custom tool (for example `hash` is one edit from `bash`). Patterns such as `read*` are not checked. pi-subagents cannot validate arbitrary extension/custom tool names before the child loads its extensions, so ensure every custom/extension name in `tools:` is registered by an extension listed in `extensions:`.

#### MCP names and warnings

Pi names each MCP server tool `mcp__<server>__<tool>`. In these names, Pi writes `_` for each character that is not a letter, a digit, or `_`. For example, the server `chrome-devtools` gives `mcp__chrome_devtools__*`. In a plain allowlist, an `mcp__` entry also turns on MCP filtering in Pi: Pi removes the MCP tools that no entry matches. `mcp__*` keeps every MCP tool. A `+name`/`-name` list does not filter MCP tools. The resource tools `list_mcp_resources`, `list_mcp_resource_templates`, and `read_mcp_resource` count as MCP tools.

If the Pi version and invocation conditions above are true, pi-subagents can add two warnings to the subagent result. They join the typo warning in one message. The warnings do not stop the launch. They also apply when `extensions:` is omitted or `all`.

The first warning is for an `mcp__` entry that contains `-`, as in `mcp__chrome-devtools__*`. That entry matches no MCP tool, and the warning suggests the spelling with `_`. For a plain allowlist, the warning also says that Pi removes the MCP tools that no other entry matches. For `+name`/`-name` entries it does not say this, because Pi filters MCP tools only for an allowlist.

The second warning is for an allowlist that has `mcp__` entries but selects neither `codemode` nor `tool_search` after `deny-tools`. An exact `codemode` or `tool_search` entry always counts, because it loads its built-in. A `*` pattern such as `code*` or `tool_*` counts only when the extension that provides the tool loads. That is the case when `extensions:` is omitted or `all`, or when it lists `builtin:codemode` or `builtin:tool-search`. For example, with `extensions: none` and `tools: read, code*, mcp__*`, the child loads only MCP, and you get the warning. Without `codemode` or `tool_search`, Pi declares (shows as callable tools) to the model only the MCP tools with `direct` exposure. This is a warning and not an error. A custom tool can call MCP tools without `codemode` or `tool_search`, and pi-subagents cannot see inside the extensions of the child.

pi-subagents gives no MCP warning for a bare `mcp` entry, because pi-mcp-adapter registers a tool with that name.

> **Pi-core skill advertisement needs `read` or `bash`.** Pi core renders the `<available_skills>` block in the child's system prompt when the active tool set includes `read` or `bash`. It prefers `read`; with only `bash`, the instruction line reads "Use bash to load a skill's file...". Since Pi 1.0.4, a `read` or `bash` tool that codemode hides still counts, and the line names no tool. If you narrow `tools:` to swap Pi's native file tools for an extension's replacements and drop both, a child relying on Pi's own block loses every allowlisted (non-injected) skill from its prompt even though the files exist on disk. Keep the built-in `read` (or `bash`) in `tools:` for such a child. Visibility annotations (`=auto`/`=manual`) work in every case: the runtime corrects the structured skill list, Pi renders its block from it, and extensions that render their own skills section from it inherit the correction. `inject-skills` is unaffected — injected skills are pasted into the task text directly.

`deny-tools` is a final named tool denylist. It can remove built-in Pi tools, extension/custom tools, or pi-subagents protocol tools after they have otherwise been selected.

```md
---
name: reviewer
tools: read,grep,mcp
extensions: npm:pi-mcp-adapter
deny-tools: bash,edit,write,ask_user
---
```

By default a child cannot launch subagents: `spawning` is `false`, which removes its `subagent`, `subagent_resume`, and `subagent_kill` tools. Set `spawning` only on agents that coordinate others. The four fields above define what such a child may do; this section adds the rules the table cannot show.

`tools:` narrows the child's work tools; it does not revoke a launch grant. When `spawning` is enabled, `subagent`, `subagent_resume`, `subagent_kill`, `subagent_status`, and `exec_command` stay available alongside a narrowed `tools:` list, exactly like `subagent_done`. Use `deny-tools` (or leave `spawning` off) to take them away. Without `spawning`, a child has `exec_command` only when its `tools:` names it exactly (see [`exec_command`](#long-commands-while-a-child-can-ask-exec_command)). `subagent_message` stays in a narrowed `tools:` list with or without `spawning`, because every child can message its parent; `deny-tools: subagent_message` or `message-to: none` takes it away.

`spawn-depth` is what stops two agents that launch each other from looping forever: the allowance drops by one at each level and never rises. `spawn-depth` and `spawn-width` bound a single burst of launches; they do not cap total token use over a long conversation. These fields are guardrails, not a security sandbox — a child that has `bash` or arbitrary extensions can still run `pi` itself.

Two environment variables set global ceilings when you start Pi: `PI_SUBAGENT_SPAWN_DEPTH` and `PI_SUBAGENT_SPAWN_WIDTH`. An agent file can tighten these for its own subtree but never raise them.

How many subagents run at once, and so how many slots there are, is a limit per session. An llm-as-a-verifier child holds one slot per attempt. The top-level session (the one you start, not a subagent) may run 16 at once by default; `PI_SUBAGENT_MAX_SPAWN_WIDTH` raises or lowers that, to a whole number from 1 to 256. `PI_SUBAGENT_SPAWN_WIDTH` still only lowers: the top-level limit is the smaller of the two, and a `PI_SUBAGENT_SPAWN_WIDTH` above 16 has no effect while `PI_SUBAGENT_MAX_SPAWN_WIDTH` is unset. `PI_SUBAGENT_MAX_SPAWN_WIDTH` applies to the top-level session only: every child session stays at 16 or below for its own children (the smallest of its `spawn-width`, its parent's `PI_SUBAGENT_SPAWN_WIDTH` ceiling and 16, at launch and at resume), so a wider swarm takes a wider top level, not deeper trees. An invalid value (not a whole number, `0`, above 256, or empty) is not replaced by 16: the session warns once at start, and every launch and resume from it fails with an error that names the variable, the value and the accepted range, until you fix or unset it.

A raise costs on one machine: each child is a separate Pi process with its own extensions and MCP servers, so 64 children start 64 of each, and all of them share the provider's rate limits, so more at once can mean more rate-limit retries rather than more throughput. Raise it step by step and watch memory, CPU and rate-limit errors.

A launch that does not fit is refused with `details.error: "spawn_width"` and says which case it is: `this launch needs <N> subagent slots, but the limit is <L>` when it can never fit (launch fewer children in one call; the top-level session's text names `PI_SUBAGENT_MAX_SPAWN_WIDTH`), or `… but only <F> of <L> are free` when running subagents hold the rest (launch at most `<F>` now, or wait for a report; `subagent_kill` frees a slot at once, and an interactive child with `auto-exit: false` keeps its slot until its pane closes).

A child's launch allowances are saved in its launch metadata and narrowed again on resume — resuming never restores a larger allowance, and the first metadata entry is authoritative, so a child cannot grant itself more by writing to its own session file.

## Child worktrees

By default a child works in the parent's folder. Two children that edit files, or a child and the parent, can then overwrite each other's work. A child worktree prevents that: the child runs in its own Git worktree, and when its run ends it hands back a branch. pi-subagents never writes a child's changes into your checkout. You, the parent model, or another subagent integrate them.

Turn it on per agent:

```md
---
name: worker
description: Implement one bounded change.
worktree: true
---
```

Or start Pi with `PI_SUBAGENT_WORKTREE=1` to use worktrees for every agent that has no `worktree` field. `worktree: false` keeps an agent in the parent checkout, also when `PI_SUBAGENT_WORKTREE=1` is set. There is no per-launch parameter. `llm-as-a-verifier` agents ignore the field, because their attempts always get worktrees.

A worktree separates files only. Paths outside it, the network, and shared services stay shared. It is not a sandbox.

### When a launch gets a worktree

The worktree belongs to the Git repository that holds the child's working folder: the agent's `cwd`, else the parent's cwd. `worktree: true` and `PI_SUBAGENT_WORKTREE=1` act the same here. Where no worktree can exist, the child runs in its folder without one:

- The folder is not inside a Git repository: Git itself answers "not a git repository", and no `.git` entry exists where Git looks for one (the folder and its parents, up to a `GIT_CEILING_DIRECTORIES` entry or a filesystem boundary, as Git does).
- The current branch has no commits yet: its HEAD names a branch that does not exist, in a new repository or on an orphan branch.
- The parent has no session file (`pi --no-session`), so no session can own the worktree. Only a `standalone` child gets this far; a `lineage-only` or `fork` child fails without a parent session file anyway.

The tool result then starts with a warning that names the child, the folder, and the reason, so the parent knows that the edits land in that folder and that no handoff comes:

```text
Warning: sub-agent "notes-writer" works directly in /home/me/notes, not in a child worktree: it is not inside a Git repository. Its edits land there, and its result has no handoff to integrate.
```

pi-subagents never runs `git init` or commits to make a worktree possible. The choice holds for the child's whole life: a child that fell back resumes in its folder, also after you create a repository there.

Every other failure fails the launch, because a repository exists but cannot be used safely:

- The folder does not exist, for example a mistyped agent `cwd`.
- Git refuses or cannot read the repository, for example a broken `.git` link or config, a repository owned by another user, or a HEAD that names a missing commit.
- Git answers "not a git repository", but a `.git` entry exists where Git looks for one, for example with a missing or damaged `.git/HEAD`.
- The parent checkout uses sparse checkout.
- The worktree folder lies inside a checkout of the repository.

The errors say what to change, for example:

```text
Git cannot read the repository of /home/me/project (git rev-parse: fatal: detected dubious ownership in repository at '/home/me/project' ...)
/home/me/project has sparse checkout enabled; sparse checkout is not supported for child worktrees (run `git sparse-checkout disable` first)
the worktree root /home/me/project/.worktrees is inside the checkout /home/me/project; set PI_SUBAGENT_WORKTREE_DIR to a folder outside every checkout of the repository
```

### What a worktree launch does

1. **Launch snapshot.** pi-subagents records the parent checkout as Git sees it: HEAD plus every tracked, staged, unstaged, and untracked file that Git does not ignore. It works on a private copy of the index, so your index, files, and branches do not change. Files flagged `assume-unchanged` or `skip-worktree` are read from disk. When nothing differs from HEAD, the snapshot is HEAD. Otherwise it is a new commit on top of HEAD, made as `pi-subagents <pi-subagents@localhost>` with hooks and signing turned off. Ignored files are not in the snapshot; see [`.worktreeinclude`](#worktreeinclude). Neither is the pi-subagents [cache folder](#where-pi-subagents-keeps-its-files) when it lies inside the checkout, because it holds copies of prompts and the environments of verified runs.
2. **Worktree.** pi-subagents runs `git worktree add --lock --reason pi-subagents`. It creates the folder `<root>/<repo>-<hash>/<child id>` on the new branch `pi-subagents/<agent>/<child id>`, which starts at the snapshot.
   - `<root>` is `PI_SUBAGENT_WORKTREE_DIR`, else `worktrees/` in the [cache folder](#where-pi-subagents-keeps-its-files) (`~/.pi/agent/cache/pi-subagents/worktrees` by default). The top-level session resolves it once, and nested children use the same folder, so a project `.pi/agent` folder cannot move it.
   - `<repo>` is the repository's folder name, made safe by the rule below, and `<hash>` is 12 hex digits of a hash of its Git common dir. All checkouts of one repository share one `<repo>-<hash>` folder.
   - `<child id>` is the first 12 hex digits of the child's session id.
   - `<repo>` and the `<agent>` part of the branch name go through one rule that makes a name safe for a folder and a branch. Each run of characters other than ASCII letters, digits, `.`, `_`, and `-` becomes one `-`. Each run of dots becomes one dot. Dots and dashes at the start and at the end are removed, and a trailing `.lock` is removed; these two steps repeat until nothing changes. An empty result becomes `repo` or `agent`. For example, the agent `review.lock` gets the branch `pi-subagents/review/<child id>`, and the agent `my agent!` gets `pi-subagents/my-agent/<child id>`.
   - The lock keeps `git worktree prune` and `git worktree remove` away from the folder while pi-subagents owns it.
   - pi-subagents never reuses a folder or a branch that already exists. The launch then fails with `the child worktree folder <folder> already exists; pi-subagents never reuses or touches a folder it did not create`, or with `the child branch <branch> already exists in <checkout>; pi-subagents never reuses or deletes a branch it did not create`.
3. **Records.** pi-subagents writes an ownership record to the records folder `<git common dir>/pi-subagents/<child id>/`. Every checkout of the repository finds it there, and Git never captures it. The parent holds the child's claim in that folder for the whole run (see [Cleanup and the leftover sweep](#cleanup-and-the-leftover-sweep)).
4. **Ignored files.** pi-subagents copies the ignored files that [`.worktreeinclude`](#worktreeinclude) lists.
5. **Start.** The child starts in `<worktree>/<path>`, where `<path>` is its working folder relative to the top of the repository. Its session file records that folder. Agent definitions, skills, and session paths still resolve from the original folder. The child gets the project skills that Pi would find in the original folder, under the same project trust, because an ignored `.pi/skills` folder exists only there. An async launch result, and the result of an async `subagent_resume`, add: `It edits its own worktree on branch <branch>; its work reaches your checkout when you integrate the handoff in its result.`

If a step fails before the child starts, pi-subagents removes the worktree, the branch, and the record that it made, without `--force`. If something stays, the error names it. An interactive launch whose first command could not be sent takes its launch data back from the pane; when the pane's launcher already took that data, the child may have started, so pi-subagents keeps the worktree, the branch, the record, and the claim, and the error says so.

A worktree child that may launch subagents gives its own worktree children a snapshot of its worktree. They hand back to it, and they use the same root. The cache files of every child in such a chain are filed under the name of the top-level session's repository, not under a worktree folder.

### The handoff

When the run ends and the child's processes are proven gone, pi-subagents captures the worktree: it commits the worktree's files, by the same rules as the snapshot, to the child branch. Then it adds a handoff block to the result, after the child's report. The block comes with every outcome: a normal end, a timeout, a provider error, a kill, and a question's "needs input" outcome, also when the child wrote no report. The expanded result view in the TUI shows it too:

````md
## Worktree handoff

- Child branch: `pi-subagents/worker/3f2a9c1d7e04`
- Launch snapshot: `b6f7fa6ce87261e90d5d3e79234732c0d80377be`
- Capture commit: `7fc63d2d744bbf3b08bb58472e3440fef16bf8c9`

Changes from the launch snapshot to the capture commit:

```text
 src/auth.ts    | 3 ++-
 src/session.ts | 1 +
 2 files changed, 3 insertions(+), 1 deletion(-)
```

To integrate them into the parent checkout, run this command exactly as written (it works from any folder):

```sh
git -C '/home/me/project' diff --no-ext-diff --no-textconv --no-color --no-relative --submodule=short -U3 --src-prefix=a/ --dst-prefix=b/ --binary b6f7fa6ce87261e90d5d3e79234732c0d80377be 7fc63d2d744bbf3b08bb58472e3440fef16bf8c9 | git -C '/home/me/project' apply --whitespace=nowarn --no-ignore-whitespace
```

These changes are not in the parent checkout yet: they reach it only when you, or an agent that does not work in its own worktree, run a command above. A new subagent launched in its own worktree starts with the parent checkout’s files at launch. Wait for the command to finish before launching a subagent that needs these changes. Applying them does not update other existing worktrees.

Notes:
- An integration command applies nothing when a hunk conflicts or an added path already exists. After any failure, check `git status` in the parent checkout before you retry.
- Keep the branch until the integration is verified. `git branch -D pi-subagents/worker/3f2a9c1d7e04` after integration also ends the ability to resume this child.
- Do not push the branch: it contains the parent's uncommitted files from launch.
````

The command takes the diff from the launch snapshot to the capture commit and applies it at the top-level folder of the parent checkout. `-C` names that folder, so the command works from any folder.

It uses `git apply`, not `git merge`. The first commit of the child branch is the launch snapshot, and it holds your uncommitted and untracked files from launch. A merge or a cherry-pick would commit that work into your history, and both refuse to run when you have uncommitted changes in a file that the child changed. The diff from the snapshot holds only the child's changes, and `git apply` writes them on top of your uncommitted work.

The options make the result the same whatever your Git settings say. A plain `git apply` run from a subfolder silently skips the paths outside it and still exits 0; `-C` prevents that. The other options turn off external diff tools, textconv filters, color, `diff.relative`, custom context and prefix settings, and whitespace fixing.

`git apply` applies nothing when a hunk conflicts, an added path already exists, or a deleted file is gone. It is not atomic for write errors: when a folder is not writable, files before it can already be written. After any failure, check `git status` before you retry.

The block has other forms:

- **No changes.** The block says that the run changed nothing and has no command. If the folder was removed and no handoff with changes was ever delivered for the child, pi-subagents also deletes the child branch and the records folder, and says so after the block: ``No handoff with changes was ever delivered for this child, so its worktree, its branch `<branch>`, and its records were removed.`` A handoff counts as delivered when its text reached the parent: as a result message, or as the tool result of a blocking launch. A folder that stays always keeps its branch. pi-subagents records each delivery in the worktree sidecar `<session file>.worktree`; when that write fails, the result says so and tells you to keep the branch.
- **Resumed run.** The block shows two ranges: all runs, from the launch snapshot, and this run, from the previous capture. Each range that holds changes has its own command. Run only one: the all-runs command when your checkout holds none of the earlier handoffs' changes, the this-run command when it holds them.
- **Rescue.** If the child left its branch (a detached HEAD or another branch), the capture goes to a rescue branch `pi-subagents/<agent>/<child id>-rescue-<n>`. The child branch does not move, and the folder stays. The block has no command: inspect the rescue branch and the folder before you integrate anything from them. The rescue commit can include commits made on the branch the child switched to.

After you integrate and check the result, delete the branch with `git branch -D <branch>`. This also ends the ability to resume the child.

#### Integrate with a subagent

An integrating subagent must run in the parent checkout: give it `worktree: false`, which matters most when `PI_SUBAGENT_WORKTREE=1` is set. A worktree child is the wrong agent to integrate: its own work lands on its own branch, in its own folder.

```md
---
name: integrator
description: Apply a handed-back child branch to the parent checkout and check the result.
worktree: false
tools: read, bash, grep
---

Run the integration command from the handoff exactly as written. If it fails, run git status, report what conflicts, and stop. Never push branches.
```

In orchestrator mode the parent cannot run `bash`, so it delegates integration to an agent like this one.

### Cleanup and the leftover sweep

After the capture, pi-subagents removes the worktree folder only when the child branch holds everything in it except ignored files:

- a fresh snapshot of the worktree has the same tree as the capture commit;
- `git status --porcelain --untracked-files=all --ignore-submodules=none` shows nothing;
- no `.git` file or folder exists below the top of the worktree, and every submodule (gitlink) folder is empty or missing.

Then it runs `git worktree unlock` and `git worktree remove` without `--force`. If Git refuses, the folder stays and is locked again; when Git deleted its record of the worktree while it refused (see the sweep rules below), the line says so and leaves the folder to the next sweep. pi-subagents never uses `--force`. When the last child worktree of a repository is gone, it also removes the empty `<repo>-<hash>` folder. When the folder stays after a capture on the child branch, a line after the handoff block names the folder, the branch, and the reason: ``The child worktree <folder> was kept (branch `<branch>`): <reason>``. Ignored files in the folder, including the `.worktreeinclude` copies, are disposable: removal deletes them, and changes the child made to them are not saved.

A child counts as stopped only when every process known for it is gone: the PID and process group that the child writes to `child.json` in its records folder each time its session starts, and, for a background child, the process that the parent spawned. A process is gone when its PID no longer exists and no member of its process group remains. After the child exits, pi-subagents waits up to 2 seconds for this proof. An unconfirmed kill, a pane that did not close, a surviving group member, or a child that never wrote `child.json` and that the parent did not spawn itself keeps the folder without a capture, and the result says so:

```text
The child worktree <folder> was kept (branch `pi-subagents/worker/3f2a9c1d7e04`): nothing was captured, because the child is not proven stopped: <reason>. Its records stay for the leftover sweep or a resume, which act only once the child is proven stopped.
```

**A subagent that continues in the folder.** A subagent launched or resumed with `parent-close-policy: continue` and no worktree of its own can keep working in a worktree child's folder after the child ends. This holds also when a subagent without a worktree in between launched it: every launch, resume and wrap-up passes on `PI_SUBAGENT_FOLDER_WORKTREE` and `PI_SUBAGENT_FOLDER_WORKTREE_RECORDS`, naming the worktree whose folder the child works in, while the child's folder stays inside that worktree, and blanks them otherwise. A folder counts as inside by where it physically lies: a link inside the worktree that points to a folder outside it is outside. Before such a subagent starts, its launcher writes one file for it under `keep/` in that worktree's records folder; when that write fails, the launch or resume is refused, before any transcript is copied for it. pi-subagents then never captures or removes that worktree: not at the child's run end, not in the leftover sweep, not in a verified run. It takes no snapshot, moves no branch and leaves the folder and its Git index exactly as they are, so the child's work stays only in the folder. The result says so:

```text
The child worktree <folder> was kept (branch `pi-subagents/worker/3f2a9c1d7e04`): nothing was captured, because a subagent launched with parent-close-policy: continue works in this folder (recorded: k-grand) and may outlive the child, so pi-subagents never captures or removes this worktree. The child's work is only in the folder. Once no subagent works there any more, check the folder, save what you need (for example commit it on branch `pi-subagents/worker/3f2a9c1d7e04`), then remove it yourself with `git worktree unlock '<folder>'` and `git worktree remove '<folder>'`
```

The folder in both commands is quoted for the shell. When the child is also not proven stopped, the result says the same and adds that warning. The leftover sweep lists such a child on every run with the same reason. After you removed the folder and deleted the branch, the sweep deletes its records. A subagent with `parent-close-policy: terminate`, or one whose folder is outside the worktree, does not keep it.

Known limit: the `keep/` check is not synchronized with a launch. A capture or sweep that has already passed its check can still remove the worktree if, at that moment, another process in it records and starts a continued subagent; that subagent then works in a removed folder and its later writes are lost.

**Parent exit.** When the parent session exits, it stops its worktree children (`parent-close-policy: terminate`) and waits up to 10 seconds in total for them to be proven stopped and captured. A capture that has started is waited for. A child that is not captured by then keeps its folder: nothing is captured, its record says `stopping`, and its claim is released for the leftover sweep. A child that `parent-close-policy: continue` leaves running is handed to the sweep at once: its claim is released, its records stay as they are, and nothing is captured when it ends later. A parent `/reload` is not an exit: running children, their watchers, and their claims stay, and the reloaded session receives their results.

**Leftover sweep.** A folder stays when Pi exits during a run, when the stop cannot be proven, or when the folder holds content the branch cannot save. Each time a top-level session starts or reloads, pi-subagents sweeps the repository of the session's folder in the background. It stops at once when `<git common dir>/pi-subagents/` does not exist. For each child there, it takes the child's claim, and skips the child when the claim holder runs or is not proven stopped. It captures a child that is proven stopped, removes its folder by the rules above, and shows one line per child it saved, removed or kept. The kept children come as one warning; the saved and removed ones come as a separate info notice:

```text
Saved leftover child 3f2a9c1d7e04 on branch pi-subagents/worker/3f2a9c1d7e04 and removed its worktree /home/me/.pi/agent/cache/pi-subagents/worktrees/project-1a2b3c4d5e6f/3f2a9c1d7e04.
Kept leftover child worktree /home/me/.pi/agent/cache/pi-subagents/worktrees/project-1a2b3c4d5e6f/9e8d7c6b5a43 (child 9e8d7c6b5a43): the child may still be running: PID 41235 or process group 41230 is not proven gone
```

The sweep rules:

- It never touches a worktree without a record, and a child session never sweeps.
- It never delivers a handoff and never deletes a branch. To integrate a branch that the sweep saved, resume the child: its next handoff includes the saved work. Or, when you integrated none of the child's earlier handoffs, use the integration command with the `snapshotCommit` from `record.json` in the records folder as the first commit and the branch as the second.
- It deletes a records folder when the worktree and the child branch are both gone, without a line: nothing is left to recover. While the branch exists, the records stay, because resume needs them.
- It deletes an empty records folder (no `record.json`, no `child.json`, no claim) without a line. A folder that holds only the claim of a launcher that is gone is listed instead, at every sweep, and the sweep never takes that claim: the launch stopped before it wrote `record.json`, so a worktree and a branch of that child can be left. The line says to check `git worktree list` and `git branch --list '*/<child id>'`, and then to delete the folder by hand.
- Several Pi sessions that start in the same repository at once sweep at the same time. A sweep never creates a records folder, and pi-subagents deletes a records folder by first moving it in one step to `<git common dir>/pi-subagents-removed/`, so another sweep or a claim attempt never finds a half-deleted folder. A moved folder that a claim attempt was still writing into is deleted by the next sweep. The empty `pi-subagents-removed` folder stays. The sweep never deletes through a symlink there, and it lists a moved folder that it cannot delete (`Could not finish deleting the moved records folder <folder>: <reason>`) and goes on with the other children.
- A child that was captured before and whose folder stayed (a rescue, or content the branch cannot save) is not listed again: the handoff or sweep line of that capture already named the folder. The sweep never removes such a folder, because a process the child started, such as a database server, may still use it, and its ignored files are not checked. Check the folder, stop what still runs there (`lsof +D <folder>`), then remove it yourself with `git worktree unlock <folder>` and `git worktree remove <folder>`.
- A worktree that Git lost track of is compared with its child branch and deleted when nothing would be lost. This happens when a process that the child left running, such as a database server, writes into the folder while `git worktree remove` runs: Git fails with `Directory not empty`, but it still deletes its record of the worktree, so the folder stays and Git can no longer read it. The removal then only reports it, with `lsof +D <folder>` to find the writing process. The sweep acts only on a folder whose `.git` file still names Git's deleted record in this repository: it reads the folder against the tip of the child branch, with the repository's ignore rules and with `core.ignorecase` off. When every file that is not ignored is on the branch, no repository is nested in the folder, and every submodule (gitlink) folder is empty or missing, it deletes the folder with its ignored files, the same files a removal through Git deletes, and shows `Removed leftover child worktree <folder> (child <id>): Git had lost track of it, and branch <branch> holds all of its content except ignored files.` Otherwise the folder stays and the line names the files the branch lacks. A delete that fails, because a process still writes there, names the folder and `lsof +D <folder>` to find that process. The sweep does not stop such a process: it is not in the child's process group, so pi-subagents cannot prove it belongs to the child. Stop it before the next Pi start: like `git worktree remove`, the sweep checks the folder and then deletes it, so a file that such a process writes between the check and the delete is lost.
- A child that never wrote `child.json` is listed, not captured: `no process identity recorded (child.json is missing), so the child cannot be proven stopped`. See the recovery by hand in [Resuming child sessions](#resuming-child-sessions).
- A child launched under another `PI_SUBAGENT_WORKTREE_DIR` is listed on every sweep and never captured, until Pi runs with that setting again. The sweep cannot tell which root an unknown folder belongs to, because `record.json` does not store the root. The reason names the folders that this session expects and says to start Pi with that setting.
- The folders of `llm-as-a-verifier` attempts stay while their run is not final, and the sweep lists nothing for them. After that, the rules above apply, with the process that the supervisor recorded for the attempt.

**Claims and `takeover/`.** Launch, resume, the timeout restart, capture, removal, and the sweep act on a child only while they hold its claim: the `claim/` folder in the child's records folder. A claim whose holder is proven gone is taken over inside a short-lived `takeover/` folder. pi-subagents never removes a leftover `takeover/` folder or an unreadable claim by itself. The sweep keeps such a child and lists the message, and `subagent_resume` fails with it, also when no claim exists:

```text
/home/me/project/.git/pi-subagents/3f2a9c1d7e04/takeover exists: another session is taking over this claim, or a takeover was interrupted; it is never removed automatically, delete /home/me/project/.git/pi-subagents/3f2a9c1d7e04/takeover only when no Pi session uses this repository
```

An unreadable claim gives `the claim <folder>/claim cannot be read (<reason>); delete <folder>/claim only when no Pi session uses this repository`. To fix either, close every Pi session that uses the repository, then delete the folder that the message names:

```bash
rm -r '/home/me/project/.git/pi-subagents/3f2a9c1d7e04/takeover'
```

Two other errors look similar but need a different response. Do not delete anything for them:

- A claim that a session holds gives `the claim <path> is held by session <id> (PID <pid>, process group <pgid>), which is running or not proven stopped`. The claim is readable and valid, and the session that holds it may still work on the child. `subagent_resume` fails with this message, and the sweep skips the child without a notice. Wait until that session releases the claim, or until its process is gone, and try again.
- A `record.json` or `child.json` in the records folder that cannot be used gives `the worktree record file <file> cannot be used: <reason>`. The reason says whether the file is missing, unreadable, or malformed. pi-subagents then does not act on the child: the resume fails, and the sweep keeps the folder and lists the message. Check the folder and the branch by hand, as for a child that is not proven stopped.

### `.worktreeinclude`

The launch snapshot leaves out ignored files, such as `.env` or `node_modules`. To give a child copies of some of them, list them in `.worktreeinclude` at the top level of the parent checkout, in `.gitignore` syntax:

```gitignore
.env
.env.local
node_modules/
```

pi-subagents copies each file that the list matches and that Git ignores. A file that Git does not ignore is already in the snapshot, so the list does not copy it.

- Regular files keep their mode. On file systems that support it (APFS, Btrfs, XFS), the copy is a clone and takes little space.
- Symbolic links are copied as links with the same target text, so relative links such as `node_modules/.bin/*` keep working. After all copies are made, pi-subagents resolves each copied link from its new place, through every link in its chain.
  - A link that resolves within the child's own worktree is allowed, although that worktree is inside the worktree root.
  - The launch fails when any place in the chain is inside another checkout of the repository or elsewhere in the worktree root, also when the chain ends outside it. An example is an absolute link into the parent checkout: `links copied for .worktreeinclude resolve into a protected checkout: <link> (resolves to <path>, inside <checkout>)`.
  - A chain of more than 40 links fails the launch: `the link <path> copied for .worktreeinclude cannot be resolved: it passes more than 40 links (a link loop)`.
- Untracked nested repositories are not copied, and neither are entries that are not files or links.
- A copy never replaces an entry. When a destination already exists in the worktree, or a folder on its way is a link or a file, the launch fails before anything is copied: `the child worktree already holds entries where .worktreeinclude copies must go, so nothing was copied: <entries>`.
- A listed file that cannot be read fails the launch: `cannot read <file>, which .worktreeinclude lists for the child worktree: <error>`.
- After copying, the worktree must show no untracked entries, because a capture would save them into the branch. Otherwise the launch fails: `copies made for .worktreeinclude show as untracked in the child worktree <worktree>, so a capture would save them: <paths>`.

The copies stay ignored in the worktree, so they are disposable: removal deletes them, and the branch never holds them. When resume creates a missing folder again, it copies the files again from the parent's current files.

### The worktree note

A worktree child gets a note in its system prompt. The note names its worktree and the parent checkout, tells the child to edit the repository only in its worktree, and tells it to use the same path in its worktree when its task, earlier messages, or files name a path in the parent checkout. It says that the child branch is checked out on purpose: the child may commit on it, but must not create, switch, or push branches. It lists the folders whose content is never saved: the gitlink entries of the worktree's HEAD, that is, submodules and untracked nested repositories that have a commit.

On every session start, also after a reload, the child writes its PID and process group to `child.json` in its records folder, which the [proof of stop](#cleanup-and-the-leftover-sweep) needs. When that write fails, the child shows a warning.

Nothing enforces the note. A worktree child can read and write every path its tools reach, other checkouts of the repository included; only the changes in its own worktree are handed back. Use OS or container isolation for a hard boundary.

### Unsupported cases and limits

- **Sparse checkout.** A parent checkout with sparse checkout enabled fails the launch (see [When a launch gets a worktree](#when-a-launch-gets-a-worktree)). If the child turns sparse checkout on in its worktree, nothing is captured, and the folder stays.
- **Submodules.** They are not initialized in a child worktree, so their folders are empty. Content written into a submodule folder is not saved, and it keeps the folder, because removal would delete it.
- **Untracked nested repositories.** These are folders in the parent checkout with their own `.git` that the parent does not track.
  - One that has a commit is saved in the snapshot as a gitlink, so it arrives as an empty folder. The child note lists it. Nothing written in it is ever saved, and content in it keeps the folder.
  - One without a commit is left out of the snapshot. It is absent in the child, and the child note does not list it. Ordinary files that the child writes later at that path are saved like any other file.
- **Writes during the snapshot.** The snapshot is not atomic. A file that the parent writes while the snapshot runs can be read half-written.
- **Large untracked files.** Untracked files that Git does not ignore are written into the repository's object store at every launch. Ignore large files, and list them in `.worktreeinclude` when a child needs them.

### Git hooks and filters

`git worktree add` runs with your Git configuration. A `post-checkout` hook and filters such as Git LFS run in every new worktree, and again when resume creates a missing folder. They run outside Pi's project trust (`trust-project`), and they add time to every launch. Clean and smudge filters can also change file bytes between the parent checkout and the worktree. The snapshot and capture commits themselves run with hooks and signing turned off.

### Context files and project settings

Pi loads context files (`AGENTS.override.md`, `AGENTS.md`, `CLAUDE.md`) from the agent config root and from every ancestor of the working folder. A worktree child works below the worktree root, so it sees other files than a child in the parent checkout:

- Context files inside the repository load from the worktree. The worktree holds them when Git tracks them, or when they are untracked and not ignored. An ignored one is there only when `.worktreeinclude` lists it.
- Context files in the folders above the repository load only when they are also above the worktree root. With the default root, `~/AGENTS.md` still loads, but `~/code/AGENTS.md` for a repository in `~/code/project` does not.

Pi in the child also reads project settings (`.pi/settings.json`) from its working folder in the worktree. An ignored `.pi/` folder is missing there unless `.worktreeinclude` lists it.

### Do not push child branches

A child branch starts with the launch snapshot, so it holds your uncommitted and untracked files from launch, including files you did not mean to commit. `git push --all` or `git push --mirror` publishes them. Keep child branches local, and delete them after integration.

### Git version

Child worktrees need Git 2.36 or later. pi-subagents lists the checkouts of a repository with `git worktree list --porcelain -z`, which Git 2.36 added, and creates locked worktrees with `git worktree add --lock --reason`, which needs Git 2.33. pi-subagents does not check the version; with an older Git, the launch fails with Git's own error.

## Parent shutdown policy

Set `parent-close-policy` in the agent frontmatter:

```yaml
---
name: scout
parent-close-policy: continue
---
```

| Value | Effect |
| --- | --- |
| `terminate` | Stop the child when the parent session exits |
| `continue` | Leave the child running and stop delivering its result to the closed parent. The parent stops watching the child's pane (it neither reads its result nor closes the pane) and frees its launch slot, so a new session (`/new`, resume, fork) in the same Pi can launch at once |

The default is `terminate`.

A `continue` background child whose timeout wrap-up restart is still starting when the parent exits finishes starting and runs on unwatched, like any `continue` child: the exited parent no longer enforces its timeout, and its exit does not wait for that start. A worktree child is the exception: the parent waits for the start before it leaves the worktree records, so that no record write is cut off.

Known limits: while a background child in a herdr-core terminal is still starting its wrap-up restart, the exiting parent's process can stay alive until the start is acknowledged, up to about 30 seconds. When the parent exits just between the old process's exit and the restart, a deadline that has already passed can still abort that restart.

A parent `/reload` is not an exit: children keep running, and the reloaded session receives their results. For worktree children at parent exit, see [Cleanup and the leftover sweep](#cleanup-and-the-leftover-sweep).

## UI

The parent session gets a live widget above the editor. It shows running children, elapsed time, activity, and context usage. The header's time (`[-] Agents · 2 running · 12m 40s`) follows the same rule as the [Jobs widget](#long-commands-while-a-child-can-ask-exec_command)'s: it counts from the start of the oldest subagent in the current unbroken stretch in which at least one subagent ran, keeps counting when an early subagent ends while a later one still runs, and starts over after a moment with none running; a `/reload` keeps it. Each child's last line names its current step and how long it has been on it, counting up live: `codemode… · 12m 40s`, `thinking… · 35s`. The time counts from the newest message that the child's current run wrote to its session file (the message that made the call while a tool call runs, the last tool result while the model works on its next reply, the reply that the line shows), and from the launch or resume while that run has written no message yet; a newest message without a readable timestamp shows no time. A resumed child's line never shows a reply from an earlier run. A line too long for the terminal is cut with `…` before the time, so the time stays whole. The running attempts of an [LLM-as-a-verifier](#llm-as-a-verifier) run show their step time the same way. In the `/subagents` list (Alt+S by default, see [Keybindings](#keybindings)), the last line of a running child ends with the same time once its session file names a step. Durations in the widget and in the list read like `54m 19s`. Both panels take their colors from the active Pi theme: each header is tinted from its mark through its last count, with the mark and the name in the panel's own accent (Jobs from the theme's heading color, Agents from its accent border color) and the counts and the time in the text color; the rows keep the terminal background, with the `▸` and the current step in the panel's accent, names, titles and times in the text color, an agent's type (`(reviewer)`) in a softer accent, or in the panel's accent and bold while the parent waits on that agent, and connectors, ids, statistics, model names and the `... (+N more …)` rows in a secondary text color. A theme that has only terminal palette indices (Pi's system theme on a terminal that reported no colors) draws with those theme colors on the terminal's own background, without a tint. The widget has no animation: a still `▸` marks each running child, and the widget is redrawn only when its text changes, so about once a second while children run (its times count in seconds) and at once when a child's step changes, which it learns by watching the children's session folders (a folder that is renamed away and made again is watched and read again; when a folder above it is replaced, which the watch does not report, the next time-label redraw finds that out and reads again); a parent with no running child redraws nothing. The widget reads only the lines a session file added since its last read, and reads the whole file again when the file shrank, was replaced, changed without growing, or grew while its first bytes or the bytes before the last read's end changed (a rewrite that keeps size, modification time and those bytes is not noticed; Pi only appends to a session file); it keeps no unfinished last line in memory, only where it starts, and reads that line once its newline arrives; like Pi, it skips a line that is not valid JSON.

The Agents panel and the Jobs panel collapse and expand each on its own, and both start collapsed. By default ([keybindings](#keybindings)) Alt+Shift+S toggles the Agents panel and Alt+Shift+J the Jobs panel. Alt+Shift keys need a terminal that sends extended keys (the Kitty keyboard protocol or modifyOtherKeys; see Pi's `docs/terminal-setup.md` and `docs/tmux.md`); otherwise [rebind](#keybindings) them to a key the terminal sends, such as an `alt+<letter>` or `ctrl+<letter>` that Pi does not use; in Pi's fullscreen mode (its default `tuiMode`) a left click on the mark at the start of a panel's header (`[-]` while expanded, `[+]` while collapsed) does the same, and a click anywhere else, the rest of the header included, does nothing, so text selection keeps working (in regular mode only the keys work, because Pi sends mouse events to extensions only in fullscreen mode). A collapsed panel keeps only its header row, its mark turned to `[+]`, and the header keeps updating: `[+] Agents · 2 running · 12m 40s`, `[+] Jobs · 3 running · 4m 2s`. A narrow terminal cuts the header from its end with `…`, never the mark. Every other row goes, the `... (+N more …)` row too. An expanded panel looks as described above. A key pressed while its panel is not on screen (nothing running) still flips the choice and says so in a short notice. The choice is saved in `pi-subagents.json` in Pi's agent dir, next to [`orchestratorDefault`](#how-to-use-it), as a `panels` object that gives each panel the word `"collapsed"` or `"expanded"`, and read at each session start and `/reload`:

```json
{
  "panels": { "agents": "expanded", "jobs": "collapsed" }
}
```

A missing panel means collapsed; so that the file shows the setting, a top-level session in Pi's TUI adds a missing panel as `"collapsed"`, together with any missing [keybinding](#keybindings), without a notice (a child, a `pi -p`, JSON or RPC run, and a file that cannot be read leave the file as it is, and a `panels` value that is not an object is left as you wrote it). A save keeps the other panel's entry and every other key in the file. pi-subagents shows no notice about what the file holds: a file that cannot be read as a JSON object, a panel value that is neither word, or a `panels` value that is not an object makes the panel use its current or default state (collapsed), and the file is left as you wrote it. Only a toggle that cannot be saved (the file cannot be read or written, or `panels` is not an object) says so; the panel still flips for this session. In RPC mode the Agents panel sends only its header line while collapsed.

A subagent's own pane shows one line above its editor that names it: `This pane: night-scout · scout`, the name and then the agent definition it runs. A narrow pane drops `· scout` first, then `This pane:`, and only then cuts the name with `…`.

### Keybindings

Every key this extension adds can be changed in `pi-subagents.json` in Pi's agent dir, under one `keybindings` object that maps an action id to a key or a list of keys, in the key syntax of Pi's own `keybindings.json` (see Pi's `docs/keybindings.md`):

| Action id | Default | What it does |
|---|---|---|
| `agents.list.toggle` | `alt+s` | opens and closes `/subagents` |
| `agents.panel.toggle` | `alt+shift+s` | collapses or expands the Agents panel |
| `jobs.list.toggle` | `ctrl+alt+b` | opens and closes the `/jobs` overlay |
| `jobs.panel.toggle` | `alt+shift+j` | collapses or expands the Jobs panel |

```json
{
  "keybindings": {
    "jobs.panel.toggle": "alt+shift+b",
    "jobs.list.toggle": []
  }
}
```

A missing object or action keeps the default. A list binds several keys, and an empty list turns the action off. The panels and overlays show the first key of an action in their hints, written the way Pi writes keys (`Option` instead of `Alt` on macOS), and a hint for a turned-off action names its command instead (`... (+3 more subagents — /subagents to show all)`). The file is read when the extension loads, so a change applies after `/reload` or a restart. So that the file shows every key you can change, a top-level session in Pi's TUI adds each action the `keybindings` object leaves out, with its default key, together with any missing [panel](#ui), without a notice (it creates the file when there is none); it keeps every key you wrote, an empty list too, and the file's other keys. A child, a `pi -p`, JSON or RPC run, and a file that cannot be read leave the file as it is, and a `keybindings` value that is not an object is left as you wrote it. A written default stays as written: when a later version changes a default, your file keeps the old key until you change it. A key that is not in Pi's syntax, a value that is not a key or a list of keys, or an unknown action id makes that action keep its default, without a notice, as every other fallback below: when a key does nothing, check the entry against this section. Keys are compared as Pi matches them: modifier order, case and Pi's aliases (`esc`, `return`) do not matter, and two keys that a terminal sends as the same bytes count as one key: `ctrl+i` and `tab`, `ctrl+m` and `enter`, `ctrl+j` and `enter` (or `shift+enter` under the Kitty keyboard protocol), `ctrl+[` and `escape`, `ctrl+h` and `backspace` (`ctrl+backspace` in Windows Terminal), `ctrl+-` and `ctrl+_`, `ctrl+alt+m` and `alt+enter`, `ctrl+alt+h` and `alt+backspace`, `ctrl+alt+-` and `ctrl+alt+_`, `alt+b`, `alt+f`, `alt+p` and `alt+n` with `alt+left`, `alt+right`, `alt+up` and `alt+down`, and a shifted symbol with and without `shift+` (`!` and `shift+!`). Which symbol Shift gives with a key depends on the keyboard layout, so `shift+1` and `!` count as two keys here, although a US layout types one with the other. A key bound to two of these actions goes to neither. A key that one of Pi's protected shortcuts uses (interrupt, clear, exit, suspend, thinking and model cycling, model select, tool output, external editor, copy, follow-up, submit, select confirm and cancel, delete to line end) is caught here under any spelling, with the keys your Pi `keybindings.json` gives those shortcuts: it is not registered, the action keeps its other keys, and an action left with none uses its default, unless that is protected too. Pi settles any other clash and warns about it at startup: a key that a non-protected Pi shortcut uses goes to this extension, and a key that another extension registers too goes to the one loaded last.

Inside `/subagents` and `/jobs`, the overlay's own controls (Enter, Esc, the arrows, Ctrl+O, the letter keys) and a message field being typed in take a key first; a configured overlay key closes the overlay only where none of them uses it.

Rebind a key when your terminal or multiplexer catches it before Pi, for example Herdr binding `alt-shift-j` and `alt-j` to pane moves; Pi's `docs/terminal-setup.md` covers terminals and multiplexers that change or drop keys. On macOS, Alt shortcuts reach Pi only when the terminal sends Option as Alt (Meta), a setting in the terminal's preferences.

Every `subagent` call requires both a strict `name` and a short `title`.

- `name` is the machine handle used in launch/result text and kill/wait targeting. Use lower-kebab `<scope>-<role>`, 2-4 words, max 32 characters: `auth-scout`, `diff-reviewer`, `session-tester`.
- `title` is the human label shown in the widget/session UI. Use sentence-case prose, 3-8 words: `Auth implementation map`, `Local diff bug review`.

Child sessions can also get session titles like:

```text
(scout) Auth flow reconnaissance
```

Disable child session titles with `PI_SUBAGENT_DISABLE_SESSION_TITLES=1`.

### The jobs overlay

`/jobs` or Ctrl+Alt+B (the default [key](#keybindings); the same key again closes it) opens one view of the background jobs of this session and of every running subagent below it, in the editor slot as `/subagents` does. With no job and no running foreground `bash` call anywhere it shows `No background jobs.` and opens nothing. The tree lists `this session` first, then each running member depth-first, indented 2 columns per depth; a member with no job and a finished member are left out, and a running member below a finished one is still listed. A member whose state file fails the `subagent_status` health check (written by an earlier run, or its process ended without recording its exit) shows its jobs as `last known`, never as running, and offers no message and no foreground call. The Jobs panel is hidden while the overlay is open. The body is as tall as its content, capped so the hints, the bottom rule, Pi's footer and a few chat rows stay visible on any terminal height; when every job leaves while it is open, it says `No background jobs.` and only Esc remains. Under each heading come first the member's foreground `bash` calls that still run (oldest first, marked `fg`, with the command's first line and the elapsed time; see `b` below), then the running jobs (newest first, with their elapsed time and, for a job of this session with a time limit, the limit: `34s of 30m`), then at most 5 ended ones (newest first, with their age), as a child's state file keeps them. A job without a title shows its command's first line.

Below 100 columns the list drills in (Enter opens a job, Esc goes back, Esc again closes); from 100 columns the tree and the selected job's view sit side by side, and Enter opens the job full width. The job view shows the whole title, a meta line (`j-3f2a · running 12m 4s`, `running 34s of 30m` with a time limit, `exited 1 after 12s · 1m ago`, `stopped by you after 12m 4s`), the command highlighted as bash in at most 2 lines (Ctrl+O shows it whole; a job without a title has its command as its title, cut the same way), and the log under an `output` rule that says `● live` while it follows a running job, `paused · N new` after ↑ or PgUp (the view stays on its rows and counts every line that arrives, also past the 64 KiB it shows; `paused · new output`, without a number, when the count cannot be known: the log was cut, more than 64 KiB arrived between two reads, or a subagent's job is read from its state file; End follows again, Home goes to the top), `stopping…` and then the end state. PgUp and PgDn page the log in Pi's fullscreen mode too: the overlay takes them from the transcript while it is open. The view shows at most the log's last 64 KiB; when there is more, its top row says `earlier lines are in the log file`. With Ctrl+O the command, the rule and the log scroll as one document, so PgDn reaches the command's end; End, or a scroll past the document's last page, follows the log again and folds the command back to 2 lines. Own jobs read their log when it grows; a subagent's job reads its log from its own session's folder (the same path check as `subagent_status`); a subagent's tree, state files and logs are read once a second while the overlay is open and never while it is closed, and an editor key never re-reads a log. A log that cannot be read shows `log unavailable: <reason>`; a subagent's job falls back to the state file's last 2 KiB.

- `k` on a running job of this session opens the stop sheet: a note for the agent, and Tab toggles *Wake the agent* / *Don't wake*. A job that the agent or its time limit starts stopping while the sheet is open closes it with `already stopping`. Pasted text counts as typed (never Pi's `[paste #1 …]` marker), and direction marks, direction overrides and line separators show escaped in the sheet and reach the agent escaped. Enter stops the job as the operator (see [`exec_command`](#long-commands-while-a-child-can-ask-exec_command)). A subagent's job has no `k`: its jobs live in its own process.
- `b` on a foreground `bash` call moves it into a background job without stopping the command ([moving a running bash call](#long-commands-while-a-child-can-ask-exec_command)). This session's calls come from pi-subagents' own `bash`; a subagent's come from its state file, which marks a running call movable only while pi-subagents' `bash` holds it and a move could work there (a state file without that mark, or one that fails the health check, offers none). The call's view shows its command and a meta line (`foreground bash call · running 2m 5s`, `… in a script` for a call inside a codemode script); its output stays in the chat for this session, and a subagent's shows the state file's last 2 KiB. `b` opens the move sheet: an optional note for the agent, with the same paste and escaping rules as the stop sheet, and the limit of the move: a subagent's job cannot be stopped from here, and a subagent without `exec_command` cannot stop it either, so it ends by itself, at its own timeout, or with the subagent. The sheet stays on the call it opened on: a later call with the same id is another row. On a short terminal or beside a long draft the sheet gives up its title and the editor's upper rows before the limit; when even then the limit does not fit, Enter moves nothing and says `Not moved: make the terminal taller to read what the move means`. Enter also moves nothing before the screen has drawn the sheet with its whole limit at the terminal's current size, and after typing or a resize until the next draw (`Not moved: what the move means was not on screen yet; read it, then press Enter`). Enter moves the call: this session's call directly, as the operator, and only the invocation the row showed (`Not moved: that bash call is no longer running` for a stale row), and a note goes to this session's agent once, whole, as the operator's message (as `m` sends it), besides the quote in the call's text; a direct child's call through a `background` letter from this session's inbox, which the child's text attributes to the operator, after a fresh read of the child's state file checks that the call still runs; the letter names that call, so the child moves it or nothing (`Not moved: that bash call is no longer running`), also when it runs several `bash` calls. The result line says `Moved to the background: job j-3f2a`, `Moved api-builder's call to the background: job j-3f2a` (`Moved, cannot be stopped: job j-3f2a of api-builder, which has no exec_command; …` when the child cannot stop it, the limit first so that a short result row keeps it), `Queued for api-builder`, `Not confirmed: …` (no move receipt within 10 seconds, a receipt that could not be read, or a failure after the letter went out: the move may have happened) or `Not moved: <reason>`; a refusal keeps the note in the sheet while the row is listed. A deeper member's call is read-only: the hints say `only its direct parent can move a command`, and `b` shows that reason. A call that ends while its sheet is open closes the sheet with `already ended`, unless its move is already on the way. After a move the row leaves the list and the job takes its place among the member's jobs; this session's moved job is selected and takes `k` and `m` like any job. A foreground call has no `k` or `m`.
- `m` on any job opens the message sheet. The text goes with the job's facts and its newest log lines, built outward to at most 2048 bytes from what every message holds: the job's id, the operator's words and what its log holds (`The log is empty.`, `The log could not be read: <reason>.`, `No complete line in the last 64 KiB of <path>.`, or `Its log lines are left out for size; the whole log is <path>.`); then its title and state (a failed job's error cut at 240 bytes), the log path when nothing above names it, the times, the command (cut at 512 bytes), then as many of the last 20 lines as fit, with `(N earlier left out for size; the whole log is <path>)` when some do not; each piece goes in only while the whole still fits, and only a note that cannot fit beside the job's id and what its log holds is refused, with the number of bytes to cut. It goes: about a job of this session to this session's agent (a steer that starts a turn); about a direct child's job to that child, as a `request` letter from this session's inbox after the same sender checks as `subagent_message`; about a deeper member's job to the direct child on its branch, which is asked to pass it on with `subagent_message` to the final member's tree path (`root/api-builder/seed-worker`, its name as a label); with no running member on that branch, `m` shows the reason in the result line and opens no sheet, and a member without a current state file offers no `m`. A message sheet stays on its job: when the job leaves the list the sheet says `gone`, keeps the draft, and offers only Esc; it keeps the job id whole and cuts the title on a narrow terminal. On a terminal too short for a whole sheet, its leading blank and title go first. Closing the overlay cancels a pending receipt wait (a letter already written stays sent). The result line says `Sent to api-builder`, `Queued for api-builder` (no receipt within 2 seconds) or `Not sent: <reason>`, and a refused message keeps its text in the sheet; the result wraps to at most 2 rows. A result belongs to the sheet that sent it: a receipt for a sheet no longer shown is dropped, and leaving a result's sheet, screen or job retires it.

## Launching children through a wrapper

By default, the extension launches children with the same Pi entrypoint it can infer from the parent. Interactive launches also support Bun-compiled distributions, including official standalone Pi and Pi-Bolt, when their embedded Bun supports `BUN_BE_BUN=1` (Bun 1.2.16 or newer). The launcher enables Bun runtime mode only for its helper script. The child still runs as Pi, without inheriting that launcher-only flag. Ordinary Node and Bun-script launches retain their behavior.

If your real Pi command goes through a wrapper, set it:

```bash
PI_SUBAGENT_PI_COMMAND="my-wrapper pi" my-wrapper pi
```

The wrapper applies to new children and resumed children. Quoted paths work:

```bash
PI_SUBAGENT_PI_COMMAND="'/path with spaces/my-wrapper' pi" pi
```

## Where pi-subagents keeps its files

pi-subagents keeps its working files in one cache folder,
`<agent dir>/cache/pi-subagents`, where the agent dir is `~/.pi/agent` unless
`PI_CODING_AGENT_DIR` or `--agent-dir` names another. `PI_SUBAGENT_CACHE_DIR`
replaces the whole folder. Children use the folder of the session that
launched them. The settings pi-subagents saves (the [orchestrator
default](#how-to-use-it), the [collapsed panels](#ui) and the [keybindings](#keybindings)) live outside it, in
`<agent dir>/pi-subagents.json`. A save replaces the file through a temporary file, so a reader never sees half a file; when the file is a symlink, the save goes to its target and the link stays, a link whose target is gone is never replaced, the file keeps its permissions (a new file gets `0600`), and a file you cannot write is never replaced.

```
<cache folder>/
├── llm-verifier/                     the verifier's Python environment
├── worktrees/<repo>-<hash>/<child id>/   child worktrees (can hold a child's unsaved work)
└── projects/<project>/
    ├── sessions/<session id>/
    │   ├── prompts/                  a copy of each task and system prompt a launch gave a child
    │   ├── tree/                     the session's subagent tree: member records and message log
    │   ├── swarm/<n>/                a swarm's board.md and results/
    │   └── late-cache-warming-usage.jsonl   cache-warming costs that arrived after the session closed
    ├── background-jobs/              crash records of running background jobs
    ├── transcript-exports/           exports of child transcripts
    └── verified-runs/<run id>/       llm-as-a-verifier runs
```

`<project>` is the name of the folder that holds the session's `.git`, else of
the nearest folder with a `package.json`, else of the session's folder.
Background job logs live in the temp folder instead (`PI_JOB_LOG_TEMP_ROOT`).

pi-subagents removes a job's crash record once the job's processes are gone, a
child worktree once its branch holds all of its work, and transcript exports by
their own rules; the rest stays until you delete it. Never delete `worktrees/`
by hand: a worktree that pi-subagents kept holds work that is on no branch, and
Git keeps a locked record of it (see
[Cleanup and the leftover sweep](#cleanup-and-the-leftover-sweep)).
Delete the rest of the folder, or a project in `projects/`, only when nothing
that used it still runs: no Pi session, no background job (one can outlive a session that
crashed, and only its crash record lets a later session find and stop it), and
no verified run. After that, the only loss is resuming an old session: its
earlier children can no longer be messaged, and an unfinished verified run
cannot be picked up again.

Next to each session file, pi-subagents keeps side files named
`<session file>.<kind>`: the message inbox `.inbox/`, the state `.state`,
`.exit`, `.progress`, `.wait` and `.wait-end` that a running child reports, and
`.ext`, `.worktree`, `.timeout`, `.task-budget`, `.vf-attempt`, `.durable-wait`
and `.run-usage-<id>`. A resume reads some of them, so they stay as long as their
session file. When an interactive (`tui` or `rpc`) top-level session that is
stored in `<agent dir>/sessions` starts, pi-subagents removes, in the
background, the side files in that folder whose session file is gone, all of a
session's side files together and only when none of them, and no file in its
inbox, changed for a day (Pi writes a session file only after its first
message, so a younger one can belong to a session that is starting). It keeps
them all while a `.durable-wait` marker names a running process. It removes
only names and types it writes itself: a file for each kind, and an inbox whose
`claimed/` and `receipts/` folders hold only the files the inbox writers
create; it removes those files one by one and a folder only when it is empty,
so a file written meanwhile stays. It never removes a link, the open session's
file, a file whose first line is a session header, or a folder holding a name
that is not valid UTF-8. A session stored
elsewhere (`--session`, `--session-dir`), a `pi -p` or `--mode json` run and a
subagent never clean.

## Environment variables

User-facing knobs:

| Variable | Use |
| --- | --- |
| `PI_ORCHESTRATOR_MODE` | Set `1` to turn the parent into an orchestrator (delegation-only tools, replacement system prompt). Set `0` to turn it off even when the saved global config turns it on. Any other value leaves it off and reports an error |
| `PI_SUBAGENT_SPAWN_DEPTH`, `PI_SUBAGENT_SPAWN_WIDTH` | Global ceilings on launch depth and width (see [Child tools and extensions](#child-tools-and-extensions)). An agent file can lower them for its subtree but never raise them |
| `PI_SUBAGENT_MAX_SPAWN_WIDTH` | How many subagents the top-level session may run at once: a whole number from 1 to 256 (default `16`). Children ignore it and stay at 16 or below. An invalid value warns at start and fails every launch and resume. Each child is its own Pi process with its own extensions and MCP servers, and all share the provider's rate limits (see [Child tools and extensions](#child-tools-and-extensions)) |
| `PI_SUBAGENT_DISABLE_MESSAGING` | Set `1` to turn off messages to running children: no `subagent_message` tool, no child inbox |
| `PI_SUBAGENT_PI_COMMAND` | Launch children through a wrapper command |
| `PI_CODING_AGENT_DIR` | Use a different Pi agent config root |
| `PI_SUBAGENT_WORKTREE` | Set `1` to run children in [child worktrees](#child-worktrees) for agents without a `worktree` field. Any other value leaves it off |
| `PI_SUBAGENT_WORKTREE_DIR` | Folder that holds child worktrees (default: `worktrees/` in the [cache folder](#where-pi-subagents-keeps-its-files)). It must lie outside every checkout of the repository. The top-level session reads it; nested children use the same folder |
| `PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN` | Set `1` to let the parent keep running after async launches |
| `PI_SUBAGENT_DISABLE_DURABLE_TURN` | Set `1` to make `pi -p` and `--mode json` parents wait for every launch in the tool call, with no durable turn (see [Launching and waiting](#launching-and-waiting)) |
| `PI_SUBAGENT_DISABLE_SESSION_BASH` | Set `1` in an app whose base `bash` is its own (an SDK host) to keep pi-subagents from taking over the session's `bash`: [background jobs](#long-commands-while-a-child-can-ask-exec_command) then run through that `bash`, without crash record, leftover scan or log cap, and no running call can be [moved to the background](#moving-a-childs-running-command-to-the-background). Children do not inherit it |
| `PI_SUBAGENT_DISABLE_CHILD_CONTEXT_BOUNDARY` | Set `1` for raw forks with no boundary marker |
| `PI_SUBAGENT_DISABLE_SESSION_TITLES` | Disable automatic child session names |
| `PI_SUBAGENT_IDLE_ALERT` | Whole seconds a child may stay silent inside one of its own tool calls before its parent gets an [idle alert](#idle-alerts-no-activity-inside-a-call) (default `600`; follow-ups at 3 and 9 times that silence); `0` (any all-zero spelling) or `off` turns them off. Agents with their own `idle-alert` field use theirs. Children inherit it |
| `PI_SUBAGENT_DISABLE_OBSERVATION` | Set `1` to turn off [observing children](#observing-children): no `subagent_status`, no child state files |
| `PI_SUBAGENT_CACHE_DIR` | Replaces the [cache folder](#where-pi-subagents-keeps-its-files), `<agent dir>/cache/pi-subagents`. Children inherit it |
| `PI_JOB_LOG_TEMP_ROOT` | Replaces `<os.tmpdir()>/pi-jobs-<uid>`, the folder that holds background job logs; it must be a real folder (not a link) of the current user, with no group or other permission bits |
| `PI_SUBAGENT_SHELL_READY_DELAY_MS` | Change the fixed pane startup delay before Pi sends the child command (default: 500ms) |
| `PI_SUBAGENT_HERDR_PLACEMENT` | Where interactive children open in the Herdr app: `auto` (default), `tab`, `same-tab`, or `grouped` (see [Placement](#placement)) |
| `PI_SUBAGENT_HERDR_MIN_COLUMNS` | Minimum columns that `auto` placement keeps in both halves of a split (default: `50`) |
| `PI_SUBAGENT_HERDR_MIN_ROWS` | Minimum rows of a pane that `auto` placement splits (default: `12`) |
| `PI_SUBAGENT_LLM_VERIFIER_CANDIDATES` | Default candidate count for `llm-as-a-verifier` agents that do not set `llm-as-a-verifier-candidates` |

`PI_SUBAGENT_SKILL_VISIBILITY` is a stable, read-only contract for helper extensions. pi-subagents sets it in every helper session, even when the agent has no annotations (the value is then the empty string). Split the value on commas and trim whitespace around each token. A token of the form `name=auto` or `name=manual` sets that skill's visibility. A plain name is allowed and sets no override. For the [child skills](#child-skills) example above, pi-subagents emits `context7=auto,torpathy=manual` and omits the plain name `tdd`.

When applying its global settings, pi-token-burden skips annotated names, not plain names. Changing this format is a breaking change for pi-token-burden.

Runtime internals you may see while debugging:

- `PI_DENY_TOOLS`
- `PI_SUBAGENT_EXTENSIONS`
- `PI_SUBAGENT_NAME`
- `PI_SUBAGENT_AGENT`
- `PI_SUBAGENT_PARENT_SESSION`
- `PI_SUBAGENT_SESSION`
- `PI_SUBAGENT_RUN_USAGE_FILE` (the file where the child writes its run's usage totals for its parent, a new one for every launch, resume and timeout wrap-up; see [A child's cost in the parent's totals](#a-childs-cost-in-the-parents-totals))
- `PI_SUBAGENT_SURFACE`
- `PI_SUBAGENT_AUTO_EXIT`
- `PI_SUBAGENT_MESSAGE_TO`, `PI_SUBAGENT_MESSAGE_FROM` (the child's own message rules, from its launch; set at every launch, resume and timeout wrap-up)
- `PI_SUBAGENT_PARENT_PID` (the process id of the session that launched or resumed the child, set at every launch, resume and timeout wrap-up; only when the tree directory has no record of the parent does it decide whether the parent can answer a question live: a child whose launcher process has exited takes the ask-and-end path. Otherwise the parent's member record decides, see [Asking the parent a question](#asking-the-parent-a-question))
- `PI_SUBAGENT_TREE_DIR` (the tree directory of the subagent tree, set at every launch, resume and timeout wrap-up; empty for `llm-as-a-verifier` attempts; see [Messaging anyone in the tree](#messaging-anyone-in-the-tree))
- `PI_SUBAGENT_EXEC_COMMAND` (`1` when a child that cannot launch subagents opted into `exec_command` through its `tools:`, blank otherwise; the child's helper then registers the tool; set at every launch and resume, blank at timeout wrap-up; see [`exec_command`](#long-commands-while-a-child-can-ask-exec_command))
- `PI_SUBAGENT_JOB_LOG_DIR`, `PI_SUBAGENT_JOB_LOG_ERROR` (the top-level session's background job log folder, under which a child keeps its own job logs, or why the parent could not make it, set at every launch, resume and timeout wrap-up; see [background jobs](#long-commands-while-a-child-can-ask-exec_command))
- `PI_SUBAGENT_PARENT_INBOX`, `PI_SUBAGENT_PARENT_AGENT` (the inbox and the agent of the session that launched or resumed the child, for its messages to its parent; the agent is empty for the top-level session)
- `PI_SUBAGENT_LLM_VERIFIER_VENV` (llm-as-a-verifier: pre-provisioned `llm-verifier` venv root; default `$PI_CODING_AGENT_DIR/cache/pi-subagents/llm-verifier`)
- `PI_SUBAGENT_SUPERVISOR_RUNTIME` (llm-as-a-verifier: command that runs the detached supervisor `.ts` entry)
- `PI_SUBAGENT_WORKTREE_ROOT` (child worktrees: the worktree folder that the top-level session resolved; every nested child uses it)
- `PI_SUBAGENT_WORKTREE_PATH`, `PI_SUBAGENT_WORKTREE_PARENT_ROOT`, `PI_SUBAGENT_WORKTREE_RECORDS`, `PI_SUBAGENT_WORKTREE_BRANCH` (child worktrees: the child's own worktree, the top-level folder of the parent checkout, the child's records folder, and the child branch; `llm-as-a-verifier` attempts get them too; blank for a child without a worktree)
- `PI_SUBAGENT_REPOSITORY_ROOT` (child worktrees: the top-level session's repository root, passed down the whole chain; artifacts are filed under its name)

Live test knobs:

- `PI_SUBAGENT_ALLOW_LIVE_WINDOWS`
- `PI_SUBAGENT_LIVE_MODEL`
- `PI_SUBAGENT_KEEP_E2E_TMP`
- `PI_SUBAGENT_LIVE_LOCK_PATH`
- `PI_SUBAGENT_ALLOW_VERIFIED_E2E` (llm-as-a-verifier live e2e; also needs `PI_SUBAGENT_VF_E2E_VERIFIER_MODEL=provider/model[:thinking]` for a logprobs-capable verifier, or `PI_SUBAGENT_VF_E2E_MOCK_VERIFIER=1` for the runner's mock verifier, and `PI_SUBAGENT_VF_E2E_MODEL` or `PI_SUBAGENT_LIVE_MODEL` for the candidates; `PI_SUBAGENT_VF_E2E_BROKEN_SLOT` picks the candidate slot the run breaks on purpose (default `3`), and `PI_SUBAGENT_VF_E2E_TIMEOUT_MS` bounds the run (default 25 minutes))
- `PI_SUBAGENT_PROVIDER_RECOVERY_DELAYS_MS` — override the provider-error recovery backoff windows (comma-separated ms, e.g. `10000,11000,12000`) so a live Pi process can exercise the wait → nudge → kill path without waiting the full 30/60/90s. Values below 10000ms are clamped so recovery does not race Pi's own default auto-retry backoff. Defaults to the production `30000,60000,90000`.

## herdr-core children

herdr-core is the runtime under the Herdr app and the Herdr phone app. It keeps terminals alive, and the apps show them. Each terminal sets `HC_TERMINAL_ID`, its address.

### Selection

Pi uses herdr-core when `HC_TERMINAL_ID` is set and the `herdr-core` binary is on `PATH`. No other variable changes this choice for background children, which need only herdr-core. Interactive children in a session with a UI also need the Herdr desktop app installed on the same machine and no Herdr TUI, as [Interactive children](#interactive-children) describes. Pi never calls `hc`, a name that some window managers also use. Outside a herdr-core terminal, background children run as plain processes.

### Child terminals

Each interactive child is a herdr-core child terminal of the parent's terminal, with a readable name such as `pi-reviewer-auth-review-3f2a`. The Herdr app and the phone app list it under its parent. herdr-core ends a child when its parent terminal's program ends, except a child whose `parent-close-policy` is `continue`: it starts with `--outlive-parent`. Children start with `--no-notify`, so herdr-core types no notes of its own into the parent. Closing a child kills and removes its terminal.

The parent watches a pane child without polling. The child's launcher (`src/launch/process/run-child.mjs`) holds a Unix socket connection to its parent Pi, in a private folder under the system temp folder (or under `/tmp` when that path would be too long for a socket; when both are too long, the parent falls back to the screen check below), and sends the child's exit status over it before it exits; the kernel closes the connection when the launcher dies in any other way, also when the pane is closed or the launcher is killed. The parent also follows the child's exit record (`<session file>.exit`, written by `subagent_done`, a question that ends the run, an error or the end of the session) with a file system watch on the session folder, and arms one timer for the next `timeout`, `idle-timeout` or wrap-up deadline. When that timer fires, Pi reads the child's transcript and progress record and dates the progress by the transcript entries' own times and the time the child wrote into the record (never later than the look, and never by a file's modification time, which a file server's clock sets), so a late look never extends the idle limit. While a pane child runs and none of these change, its watch costs the parent no timer, file read or `herdr-core` process. Until the launcher connects, the parent also watches for the done marker the pane's shell writes when the launcher cannot start; when the launcher has not connected after 5 seconds, or a file watch cannot be set up, Pi falls back to checking the child's screen, markers and launcher process once a second until the launcher connects. While the launcher is connected, only the child's exit record or the launcher's end settles the watch: a file watch lost then (its folder replaced or removed) falls back to reading the exit record once a second, never to the screen, the launcher process or a terminal read.

### Placement

The app shows a terminal as a pane when the terminal carries the labels `herdr.space` and `herdr.tab`. Pi places children with these labels only, so a launch never moves your focus. The desktop app must be installed on the machine that runs Pi (see [Interactive children](#interactive-children)), but its window need not be open: placement also works while you follow the session from the phone app alone. The app adds a labeled terminal to the outer split of its tab and halves the last pane there; in a tab with one pane, that is a split to the right. A `herdr.tab` id that the app does not know becomes a new tab in the space.

`PI_SUBAGENT_HERDR_PLACEMENT` picks the tab:

- `auto` (default): the parent's tab while the pane the app halves keeps at least `PI_SUBAGENT_HERDR_MIN_COLUMNS` columns (default `50`) in both halves and is at least `PI_SUBAGENT_HERDR_MIN_ROWS` rows tall (default `12`), then a tab of its own for each further child. The halved pane is the newest child this parent placed in the tab, else the parent's own pane. A pane that the app has not drawn yet reports herdr-core's default size, so Pi never counts a pane as larger than the halving makes it. When the parent's pane size is unknown, the child gets a tab of its own.
- `tab`: a tab of its own for every child.
- `same-tab`: the parent's tab for every child, with no size check. The app, not the policy, picks the direction. This policy can create small panes.
- `grouped`: the parent's tab as under `auto` while Pi can still vouch for its size, then a shared tab of the parent session instead of a tab per child. A child that does not fit the parent's tab goes into the newest shared tab this session opened in the space, with the same size check against the smallest pane there; when that pane cannot be halved, the child opens the next shared tab. Under `grouped`, Pi counts the 2 columns that the app's split costs: halving a pane of W columns leaves two panes of (W - 2) / 2 columns, rounded down (a 144-column pane becomes 71 and 71). Pi sizes a fresh shared tab by the parent's pane, measured while the parent is alone in its tab and drawn by the app. That measurement holds only while the parent's tab keeps the same panes and no pane there reports less than Pi's halving predicts; when a pane there reports less (a smaller window or screen, or a dragged divider), or a pane closed or joined, Pi drops it, stops splitting the parent's tab, and gives each new shared tab a single child until the parent is alone in its tab again. Pi reuses a shared tab only while its recorded children, their terminals and the app's list of the tab all name the same live children of this session; any change in that set (a child that ended, a pane of another parent, a nested agent or your own) makes the next child open a new shared tab, and Pi never opens a tab you closed again. A change between Pi's last look and the start of the child can still land a child in a tab that changed. A new shared tab with one child is named after that child, as under `auto`; when a second child joins, it is renamed `<parent session title> agents`, then `… agents 2` and so on per session and space (`Pi agents` for an untitled session). A launched child belongs to the session that launched it, a resumed child to the session that resumes it, and a timeout wrap-up's replacement terminal to the session and placement policy of the run it replaces. `/reload` keeps the shared tabs; the session's end (quit or a switch to another session) forgets them. Closing a shared tab ends every child in it, as closing any pane, tab or space ends the terminals in it.

The size checks of `auto` and `grouped` are estimates at launch time: Pi checks the panes it knows of when it places a child, from herdr-core's reported sizes and its own halving, and does not move a child later. A resize, a pane you add, or another window or phone size after the launch can still leave smaller panes.

Any other value fails an interactive launch or resume with an error such as:

```text
Invalid PI_SUBAGENT_HERDR_PLACEMENT value "right-stack". Expected auto, tab, same-tab, or grouped.
```

The parent environment sets the default for all interactive children. An agent can override the placement policy for its own launches through the existing [`env`](#agent-definitions) frontmatter:

```yaml
env: PI_SUBAGENT_HERDR_PLACEMENT=tab
```

The parent reads this value before it creates the child terminal. The agent value overrides the parent default. `PI_SUBAGENT_HERDR_MIN_COLUMNS` and `PI_SUBAGENT_HERDR_MIN_ROWS` remain parent-wide settings. On resume, a persisted per-agent `env` value wins; without one, the current parent default wins, then the originally persisted policy is the fallback.

A tab of its own, and a shared `grouped` tab while it holds one child, gets the child's session title through `herdr-app` once the app shows the tab; a shared tab with more children gets its parent session's title. Renaming needs the desktop window and `herdr-app` on `PATH`: from the phone alone, or when `herdr-app` is not on `PATH` (the app home folder alone passes the setup check), the tab keeps the app's own name, its number. A child of a terminal that the app does not show, such as a Pi that another agent started with `hc run`, opens where its nearest shown ancestor is. (A background child is a `pi -p` run, so its own children are background children too.) When no ancestor is shown, the child has no pane; open it from the agent list.

### Background children

When Pi runs in a herdr-core terminal, each background child runs in a herdr-core terminal of its own: a child of the parent's terminal without app labels. The Herdr app and the phone app list it under its parent without opening a pane; open or peek at it from the agent list. It is the same `pi -p` run as a plain background child, with the same arguments, environment, and input (a resumed run's prompt is piped to it), started through the launcher that interactive children use. From its terminal it takes only the terminal's identity (`HC_TERMINAL_ID`, `HC_SCOPE`, `HC_SESSION`, `HC_TERMINAL_SOCKET`, `TERM`, `TERM_PROGRAM`, `COLORTERM`), because the terminal's other values come from the herdr-core server, which `deny-env` never filtered. The launch, `subagent_resume`, and the report-only run after a timeout wrap-up all start their background run this way.

The terminal's program leads its own process group, and Pi stops, times out, and kills the child by signalling that group, as for a spawned child. herdr-core reports the exit code; the terminal's output stands in for the child's stdout and stderr tails in the result, and Pi removes the finished terminal. A `continue` child starts with `--outlive-parent`.

A finished terminal outlives its owner, the Pi process that reads its output and removes it, when that process exits first: a `continue` child's parent, or a parent that exits before it has collected a stopped child. Every hosted terminal therefore carries two labels: `pi-subagents.background.v1=1`, and `pi-subagents.owner.v1=<pid>@<hostname>`, which names its owner. Once the owner is gone, nobody else will read the output, and the terminal is removed in two ways. When the child's session ends after its owner, the child starts a reaper: a program in a hidden terminal of its own, without a parent, that removes the child's terminal once it finishes and then disappears. Every terminal the reaper misses, such as one whose owner exited after the child ended, is removed by a sweep. The sweep runs after a top-level Pi starts in a herdr-core terminal, and after each start of a hosted background child; each sweep judges at most 50 terminals, and the next sweep of the same Pi goes on after the last one it judged. An owner counts as gone only when no process of the same host holds its pid. A process that holds the pid, even a later one that reuses it, keeps the terminal, so cleanup can be late but never removes output its owner may still read. Cleanup needs a trigger: a terminal whose reaper failed stays until the next sweep, and one whose owner is alive but no longer watches it, for example after that Pi switched sessions, stays until the owner exits and a later sweep runs. Terminals of other machines (`machine/t7`) and terminals without these labels, such as those left before this cleanup existed, are never removed.

A hosted child reports its status to its terminal as Pi's interactive mode does (OSC 7501): working during its run, then done, error with the first line of the error, or idle after an abort. It names its terminal after its session. The apps show this state under the parent.

The launcher starts the child only after Pi has found the terminal's program and opened the launcher's start gate. When the terminal cannot be started or tracked, the gate stays shut, so the child has not run there and never will, and it runs as a plain background process instead. The launch result and the `subagent_resume` result warn when their run starts as a plain process, with the reason. The child's next report, its final result or a help request, carries the same warning when its last run (a launch, resume, or timeout wrap-up run) was a plain process; an earlier run's fallback is not repeated there. The trace log (`PI_SUBAGENT_TRACE_LOG`) records every fallback. A terminal that cannot be tracked and cannot be closed still never runs the child: its launcher exits without starting it, at the gate's deadline when it has already read its start data, or as soon as it finds that data removed. Verifier attempts of [LLM-as-a-verifier](#llm-as-a-verifier) runs stay plain processes.

### Child terminal label

Every herdr-core terminal that Pi starts for a child, interactive or background, carries the label `pi-subagents.child.v1=1`. It tells a child from any other program that an agent starts in a terminal of its own with `hc run`, such as a build or a server restart: the Herdr app's agent lists can nest only labelled terminals under their parent. A background child's terminal also carries the two labels of [Background children](#background-children). The reaper, which runs without a parent, carries none. Terminals started before this label existed have only their other labels.

### Outstanding work label

While a parent has running children, it labels its own terminal `pi-subagents.work.v1=<count>:<background>:<expiresAtMs>`, so the Herdr app can show work that has no terminal of its own. `count` is every running child, background or interactive, until it ends. `background` is the part of it that has no terminal: plain background processes. A background child in a terminal of its own shows under its parent by itself and is not part of `background`. The parent rewrites the label every 10 seconds with an expiry 30 seconds ahead, and removes it when the count drops to zero, on `/reload`, and when it exits. Writes are best effort: a failed rewrite is retried only by the next one, and a failed removal leaves the label until it expires, so readers ignore a label past its expiry whatever the reason. A plain background child inherits its parent's `HC_TERMINAL_ID` and reports nothing; an interactive child reports from its own terminal. Outside a herdr-core terminal, Pi reports no outstanding work.

Running [background jobs](#long-commands-while-a-child-can-ask-exec_command) are outstanding work too, but they are not children, so they have a label of their own on the same terminal: `pi-subagents.jobs.v1=<count>:<expiresAtMs>`, the number of `exec_command` jobs that still run. Pi writes it together with the work label, in the same `herdr-core label` call and with the same expiry and renewal, also while no child runs, and removes it when the last job ends. A reader that shows a session as busy while it has outstanding work reads both labels.

## Testing

The test suite requires `bun` on `PATH` to compile and run the standalone-runtime regression fixture. That test executes the real interactive launcher under Node, ordinary Bun, and Bun-compiled executables. It makes no model calls.

Unit tests:

```bash
npm run lint
npm test
```

`npm test` runs every `test/**/*.test.ts` and `src/**/test/*.test.ts` file in its own process, several files at a time, and fails a test that runs longer than 5 minutes (`--test-timeout`). It sets `NODE_COMPILE_CACHE` to a folder under `node_modules/.cache`, so Node reuses compiled code between the test processes and between runs; delete that folder to start cold.

The verified fan-out suites need no Python and no network: they run the verifier bridge against a fake runtime (`test/support/fake-verifier-runtime.ts`) that answers the runner protocol. `npm run test:live-verifier-runtime` is the opt-in check of the real runtime: it installs the pinned `llm-verifier` from PyPI into temp dirs (network, `python3`, and `uv` or the `venv` module) and runs the same runner contract on it, with no model call (the real DeepSeek probe runs only when `DEEPSEEK_API_KEY` is set).

Static checks use local dev-dependency binaries (install with `bun install`):

| Script | Tool | Purpose |
| --- | --- | --- |
| `npm run lint` / `npm run lint:fix` | Oxlint 1.94.0 + `tsrs` | Typecheck (`options.typeCheck`: the TypeScript compiler diagnostics for the files of `tsconfig.json`) and type-aware lint with the vendored anti-slop plugin (`tools/oxlint/anti-slop`, see `tools/oxlint/anti-slop/UPSTREAM.md`), plus the `pi-free` zone rules for the files the detached verifier supervisor loads (the override in `.oxlintrc.json` and `tools/oxlint/pi-free/`): no `@earendil-works/*` value import, no inline `{ type X }` import or re-export, and no load the import graph cannot follow (`require()` or `import()` without a quoted string, `createRequire` outside `const require = createRequire(import.meta.url)`, `node:module` reached any other way, `process.getBuiltinModule`). A static guard over the module syntax in use, not a sandbox. `lint:fix` applies safe autofixes only. |
| `npm run format` / `npm run format:check` | Oxfmt | Formatting for `src`, `test`, `scripts`, `tools/oxlint/pi-free`, and `tools/oxlint/test-honesty`: tabs, double quotes, semicolons, `printWidth` 120. Import sorting is off. |
| `npm run check:dead-code` | Fallow | Unused files, exports, types, and dependencies, plus circular imports and the architecture zones (`boundaries` in `.fallowrc.json`): the detached verifier supervisors and `src/worktree/*.ts` value-import only `pi-free` files, a stable folder of `src/` value-imports no feature folder, and no folder imports `src/index.ts` or `src/subagents.ts`. Top-level `import type` and `export type` may reach anything but those two files. All at `error` severity. |
| `npm run size` | `scripts/check-file-sizes.mjs` | `src` ≤ 600 LOC, `test` ≤ 1000 LOC. |
| `npm run verify` | all of the above plus `npm test` | Stops at the first failing check. |
| `npm run verify:fast` | the static checks plus `npm run test:fast` | A quick check while working, not the gate. `npm test` records how long each test file took (`node_modules/.cache/test-durations.json`); `test:fast` leaves out the files that took 4 s or more, which start real processes or wait on real timers, and runs every file the record does not know. |

Configuration lives in `.oxlintrc.json`, `.oxfmtrc.json`, and `.fallowrc.json`. Oxlint enables the `correctness`, `suspicious`, and `perf` categories at `error`, plus `no-floating-promises`, `no-misused-promises`, `no-explicit-any`, `no-non-null-assertion`, native `oxc/no-accumulating-spread`, all 18 generic anti-slop rules, the `@interfere/landmines` rules that fit a `node:test` repository (no prose comments, inferred return types, colocated and well-named tests, no test doubles, per-test time limits or silently dropped promise failures; ADR 0009 lists which are on and why the rest are off), and the repository's own `test-honesty` rules (`tools/oxlint/test-honesty/`), which apply the same test rules to `node:test`. `test-honesty/no-fixed-sleep-anywhere` replaces the upstream sleep rule: it reports every `node:test` sleep form that rule reports (not its Playwright waits; this repository has no Playwright), in helpers and fixtures too, and allows a sleep inside a deadline-bounded polling loop, which the upstream rule rejects. `docs/adr/0009-lint-rules-keep-code-and-tests-honest.md` records the policy behind them. Pedantic, style, restriction, and nursery rules stay off. Fix findings instead of suppressing them. Fallow treats `src/index.ts` as a manual entry and `src/launch/process/run-child.mjs`, `scripts/live-vf-candidate-router.mjs` and `scripts/live-slow-check.fixture.mjs` as dynamically loaded files, because they are launched by computed path. Manually run scripts count as entries only when `package.json` names them, so add a `test:*` script for every new manual script. Fallow writes a cache to `.fallow/` (gitignored).

Two tracked hooks run the checks. The pre-commit hook (`.githooks/pre-commit`) runs `format:check`, `lint` (which includes the typecheck), `check:dead-code`, `size` and the fast test tier (`test:fast`) on every commit, in under a minute; it skips the test tier while no test durations are recorded. The pre-push hook (`.githooks/pre-push`) runs `npm run verify` on every commit that the push sends, which takes minutes and uses every core. Both check a copy of the content in question (the staged files, the pushed commit), so other edits in the working tree cannot change the result. `bun install` and `npm install` enable it through the `prepare` script, which sets `core.hooksPath` to `.githooks` in a checkout of this repository. If `core.hooksPath` already has another value, the script leaves it unchanged and prints a warning.

`npm run test:cache-warming-sdk` is an offline check outside `npm test`. It loads pi-subagents into the installed Pi SDK and Pi's bundled CLI and checks delegated cache warming against a mock provider, with no network. To check another Pi build, pass its package folder as the first argument.

herdr-core tests run against a fake `herdr-core` binary:

```bash
node --test test/mux/herdr-core.test.ts
node --test test/mux/herdr-core-placement.test.ts
node --test test/launch/interactive-launch.test.ts
```

`test/mux/herdr-core.test.ts` covers detection, the setup hint, child terminal creation with Herdr app labels, I/O, screen polling, and close. `test/mux/herdr-core-placement.test.ts` covers the `auto`, `tab`, `same-tab`, and `grouped` policies and the error for any other value. `test/launch/interactive-launch.test.ts` covers launch parity for cwd, env, flags, trust-project approval, session settings, model and thinking resolution, tool narrowing, skills, lifecycle policy, forked children, and the close of a terminal whose launch command never arrives. `test/launch/background-host.test.ts` runs background children through a fake `herdr-core` that executes them, `src/child-run/watch/test/background-watch-hosted.test.ts` covers the watcher's wait for a hosted exit report, and `src/child/test/hosted-terminal-status.test.ts` covers the status reports. `src/mux/test/herdr-core-work.test.ts` covers the outstanding work label, and `src/mux/test/herdr-core-ownership.test.ts`, `src/mux/test/herdr-core-cleanup.test.ts`, and `test/mux/herdr-core-reaper.test.ts` cover the cleanup of hosted terminals.

The live scripts are a small core that proves what the unit tests cannot: the behavior of a real model, the real Herdr app and herdr-core, and real Pi processes that no unit suite starts. `test:live-herdr-pi`, `test:live-herdr-core-pi` and `test:live-herdr-timeout-wrap-up` cover child terminals, panes and tabs in the Herdr app; `test:live-herdr-wait-answer` covers messaging between a TUI parent and an interactive child; `test:live-herdr-cache-warming` covers cache warming against a real provider; `test:e2e-live-builtin-tools` covers Pi's built-in extensions and MCP servers in real children, and a real worktree child's `skills: @project` with and without project trust (scenarios `S1` and `S2`), and is the reference for the delegation classification; `test:e2e-live-background-parent` covers a real model's notes, questions and answers between `pi -p` parents and background children; `test:e2e-live-interrupt` and `test:live-herdr-interrupt` cover a real parent's `interrupt` to a child stuck in a tool call (top-level or inside a codemode script) or idle, with the same child process before and after; `test:e2e-live-bash-move` covers a real `pi -p` parent's `kind: "background"` to a background child whose long `bash` command prints a line every second: the child's call returns with the moved text, the child goes on, the job ends at its own 45 s timeout and its exit message reaches the child; `test:e2e-live-status` and `test:live-herdr-status` cover a real parent that finds out with `subagent_status` alone what its child's background jobs printed (an exit code, an error line, a code word buried in a 2,400-line log) and which foreground command the child is stuck in, and how the TUI draws those status blocks; `test:e2e-live-idle-alert` covers the idle alert with a 60 s limit (`PI_SUBAGENT_LIVE_IDLE_LIMIT_SECONDS`): alerts to a held `pi -p` parent and to an idle parent runtime in the script's own process when a child's call goes silent (a fixture tool, a silent `bash`), at 1 and 3 times the limit when the call stays silent that long, how the parent reacts, an alert even for a silent `bash` call with a larger declared `timeout`, and no alert for a call that prints every 20 s or an agent with `idle-alert: off`; its scenarios `parked` and `parked-off` cover the parked alert: a background child that starts an `exec_command` `sleep` job and ends its turn alerts its held parent once it has been parked for the limit, and not with `idle-alert: off`; its scenario `root-repeat` checks that two successive jobs in one task each get a first-step alert. The scenarios `root-parked` and `root-parked-off` cover the own-job alert: a `pi -p` root that starts a `sleep` job with a three-hour timeout and ends its turn alerts itself in its held run, and not with `PI_SUBAGENT_IDLE_ALERT=off`, where the job must have started successfully, the root must have stayed parked past the limit and the job must have ended normally (both scenarios fail on a provider error); `test:e2e-live-busy-parent` and `test:e2e-live-child-role` measure model behavior before and after a change; `test:e2e-live-verified-fanout` and `test:live-verifier-runtime` cover verified fan-out with the real verifier; `test:live-swarm` runs `/swarm` in a `pi -p` lead on a fixture Node repository with four independent stub modules and one that composes two of them, each with its own tests, and passes only when `node --test src/` then passes with the test files unchanged, the lead launched at least two children with at least two in one `subagent` call, the board (read with `readBoardProgress`) is finished, and the lead session's last swarm state is off; it prints the children per message, the lead's token use and cost, each child's reply length, and whether the lead changed the board with row edits, whole-file writes or shell redirection; `test:live-test-teardown` checks the live teardown helper against real processes.

Live scripts take their scenarios as arguments (`node scripts/<script> [scenario...]`) or as a variable (`PI_SUBAGENT_LIVE_BUILTIN_SCENARIOS`, `CELL`), and run all of them by default. `PI_SUBAGENT_LIVE_EVIDENCE_DIR` receives the sessions, fixture logs and a summary per scenario, `PI_SUBAGENT_KEEP_E2E_TMP=1` keeps the temp root, `PI_E2E_PI_BIN` names the `pi` to run, and `PI_SUBAGENT_LIVE_REPO` points a baseline run at another checkout. Run a live script with the `PI_SUBAGENT_*` variables of an enclosing subagent unset.

Live tests:

```bash
PI_SUBAGENT_ALLOW_VERIFIED_E2E=1 PI_SUBAGENT_LIVE_MODEL=provider/model:high PI_SUBAGENT_VF_E2E_VERIFIER_MODEL=provider/model npm run test:e2e-live-verified-fanout
PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1 PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking] npm run test:live-herdr-cache-warming
PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking] npm run test:e2e-live-builtin-tools
PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking] npm run test:e2e-live-background-parent
PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking] npm run test:e2e-live-interrupt
PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking] npm run test:e2e-live-bash-move
PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking] npm run test:e2e-live-status
PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking] npm run test:live-swarm
```

`test:e2e-live-verified-fanout` builds its verifier Python environment under its temp root on every run, which needs network access, unless `PI_SUBAGENT_LLM_VERIFIER_VENV` names one.

The live window tests require an explicit opt-in (`PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1`) because they open a test space in the running Herdr app. `test:live-herdr-cache-warming` keeps a TUI parent waiting first on a background job, then on an async child, and checks that the cache refreshes of each wait show as one `Cache warmed` line with their summed cost. It sets the model's cache lifetime to 60 s in its private config, so use a model whose provider keeps its cache at least that long, and an Anthropic model with thinking off or adaptive thinking (Pi does not replay budget-based thinking). With `PI_SUBAGENT_LIVE_PI_WARMS_WAITS=1` it instead runs the background-job wait against a Pi whose own warmer keeps waits warm, as a later Pi might (a fixture extension, described in the script's header, arranges it), and checks that no warm cycle holds two warms. `PI_SUBAGENT_LIVE_CACHE_PROMPT_TOKENS` (default 200000) sizes the appended system prompt: a cache miss of it must cost at least $0.05 more than two cache reads (the read it replaces and the warm), or nothing warms. Claude Haiku 5.5 warms at the default; GLM 5.3 Flash needs about 900000.

The busy-parent benchmark measures how long a child's question waits for its parent's answer while the parent runs a long command (`scripts/live-slow-check.fixture.mjs`, `SLOW_CHECK_SECONDS`, default 90). `PI_SUBAGENT_LIVE_REPO` names the checkout whose `src/index.ts` the parent loads (default: this checkout), `RUNS` the number of runs (default 1), and `OUT` a JSONL file that gets one line per run:

```bash
PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking] PI_SUBAGENT_LIVE_REPO=<baseline checkout> RUNS=5 OUT=before.jsonl npm run test:e2e-live-busy-parent
PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking] RUNS=5 OUT=after.jsonl npm run test:e2e-live-busy-parent
```

The child-role benchmark measures how a child handles an open decision, an approval its parent passes on, and its final report, so a change to what children are told can be compared before and after. A real `pi -p` parent launches the agent `role-probe` once with a fixed task and answers its messages. `CELL` selects cells (default all: `decision`, `decision-no-messaging`, `approval`, `approval-no-messaging`, `report`, `decision-fork`), `RUNS` the runs per cell, and `PI_SUBAGENT_LIVE_REPO` and `OUT` work as for the busy-parent benchmark. Each line names the run's `outcome`; a run that did not measure its cell, for example because the parent changed the task, has `ok: false` and its reasons in `invalid`. To spread provider drift over both arms, alternate them run by run with `RUNS=1`:

```bash
PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking] PI_SUBAGENT_LIVE_REPO=<baseline checkout> RUNS=5 OUT=before.jsonl npm run test:e2e-live-child-role
PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking] RUNS=5 OUT=after.jsonl npm run test:e2e-live-child-role
```

Herdr live smoke tests are guarded and bounded:

```bash
npm run test:live-herdr-pi
npm run test:live-herdr-core-pi
npm run test:live-herdr-timeout-wrap-up
npm run test:live-herdr-wait-answer
npm run test:live-herdr-interrupt
npm run test:live-herdr-status
```

Without opt-in variables, each Herdr smoke prints a `SKIP` line and exits before creating Herdr surfaces. Use the skip output as guard evidence only. It is not a real live smoke run.

Run the real Pi Herdr smoke with both live opt-ins and a model. For each scenario it starts a TUI parent Pi in a new tab of a test space and launches one blocking child whose agent sets `cwd` and `env`: an interactive child under the default placement, one under `PI_SUBAGENT_HERDR_PLACEMENT=tab`, an interactive child without auto-exit that stays open until the operator closes its pane, and two background children in hidden terminals. It checks the parent's result, the child's session, cwd and env, where the child's terminal was, and that it closed. It does not use `pi -p` as proof of interactive child behavior. `npm run test:live-herdr-core-pi` covers placement overflow (`auto` and `grouped`), background status, resume, timeout wrap-up, nesting, and a `continue` child whose parent quits first.

```bash
PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1 \
PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking] \
npm run test:live-herdr-pi
```

Run the enforced timeout wrap-up smoke with the same opt-ins. It blocks an interactive child inside a synchronous custom tool, verifies that Herdr closes that pane at the threshold, observes a replacement report-only pane on the same session, and requires the replacement to finish before the original hard deadline.

```bash
PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1 \
PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking] \
npm run test:live-herdr-timeout-wrap-up
```

`npm run test:live-herdr-wait-answer` runs a TUI parent and an interactive child that asks it a question with `subagent_message` and waits for the answer, with the same opt-ins. Its scenarios cover the answer through an idle parent, a wait that outlasts the child's `idle-timeout`, the operator's takeover of the child's pane, the reply deadline, a parent killed during the wait, a reload of the child before and during the answer, a child with messaging off, and a parent's plain note with `reply_to` that starts the next turn of an idle child with `auto-exit: false`, which first holds for the answer (the question hint for such a child, the footer, the declared wait) and then stays open until the script closes its pane (`no-auto-exit-note`). Name scenarios as arguments to run only those: `npm run test:live-herdr-wait-answer -- no-auto-exit-note`.

`npm run test:live-herdr-interrupt`, with the same opt-ins, has a TUI parent interrupt an interactive child while the child's tool call stalls (the call stops, the child replies to the message in the same process, then auto-exit closes its pane), and an idle child with `auto-exit: false` (the result says `Delivered without stopping`, the child wakes and stays open). `npm run test:e2e-live-interrupt` covers the stalled call between a `pi -p` parent and a background child, as a top-level call and inside a codemode script; once the child's call runs, the script writes a note from the child into the parent's inbox, so the parent's interrupt meets the running call rather than a model request.

`npm run test:e2e-live-status` runs two scenarios between a `pi -p` parent (no edit or write tools) and a background child. In `jobs` the child starts two jobs with `exec_command` and waits in a held tool call: job A prints 2,400 lines at once with a per-run code word at line 1,201, then a line every 0.2 s (`PI_SUBAGENT_LIVE_STATUS_JOB_SECONDS`, default 90); job B prints an error line and exits 3. Once both are on record, the script writes a note from the child into the parent's inbox, and the parent must report the exit code, the error line and the code word from `subagent_status` alone; the run fails when it opened no job with a search or a cursor, used a file tool, messaged the child, or the child did not finish on its own. In `stuck` the child runs one long foreground `bash` command, and the parent must report that exact command and how long it has run (within 30 s). Each scenario records the status calls with their arguments and result bytes, and the tokens and cost of both sessions. `npm run test:live-herdr-status`, with the window opt-ins, runs `jobs` with a TUI parent in a Herdr test space and saves the parent's screen before and after Ctrl+O as `.txt` captures under `PI_SUBAGENT_LIVE_EVIDENCE_DIR` (printed when it is unset); it checks the `▸ Status` blocks, both job rows with their running and failed icons, and that the runtime's data header is not drawn.

Every `test:live-herdr-*` script runs on `scripts/live-test-herdr-app.mjs`: they hold the live window lock, open one test space, start Pi by typing its command into the space's shell terminal, and afterwards kill and remove every terminal below the ones they opened, close the space, and restore the window's focus, also when a scenario fails, the run gets SIGINT, SIGTERM or SIGHUP, or it crashes on an uncaught exception or an unhandled rejection. A run fails when herdr-core still lists one of those terminals or the app still shows the space.

Herdr validation record for this release:

- `node --test test/mux/herdr-core.test.ts` passes the fake herdr-core contract suite.
- `node --test test/launch/interactive-launch.test.ts` passes the fake herdr-core launch parity suite.
- `npm run lint` passes type checking.
- `npm test` runs the registered Herdr mux and launch suites with every other test file.
- `npm run test:live-herdr-pi` passes its skip guard when `PI_SUBAGENT_ALLOW_LIVE_WINDOWS` and `PI_SUBAGENT_LIVE_MODEL` are unset. A real live run requires the opt-in variables above.

## Credits

- upstream foundation: [HazAT/pi-interactive-subagents](https://github.com/HazAT/pi-interactive-subagents)
- this fork: [edxeth/pi-subagents](https://github.com/edxeth/pi-subagents)

## License

MIT

