# Migrate from version 2

Your coding agent can move your pi-subagents setup from version 2.9.2 to version 3. It backs up your agents, asks for your decisions, makes the changes, and checks the result with you. Start Pi in one of your projects and type:

```text
Read https://raw.githubusercontent.com/edxeth/pi-subagents/main/docs/migrating-from-v2.md and migrate my pi-subagents setup with it. My other projects with a .pi/agents folder: none
```

Replace "none" with the folders of those projects.

## What changes for you

- A child that opens in a terminal of its own now needs the [Herdr app](herdr.md). cmux, tmux, Zellij, WezTerm, and the Herdr TUI no longer work for it. Background children run in any terminal.
- The agents in a project's `.pi/agents/` folder stay off until you trust the project.
- A child can ask its parent a question and go on with the answer. The `caller_ping` tool is gone.
- An agent that runs several attempts now returns the best one on a Git branch. It no longer stages the changes in your repository.
- You need Pi 1.5.1 or later.

You restart Pi once during the migration. Your agent tells you what to type afterward.

## Rules for the migrating agent

From here on, "you" is the agent that does the migration. Work in this order:

1. Look. Do step 1. In every project, run the searches of steps 2 to 5, `pi --version`, and `pi list`. Change none of the owner's files yet.
2. Ask. Send the owner one message with every **Ask** item of steps 1 to 5, the Pi update of step 6, and the paid checks of step 7. An item without an answer stays as it is.
3. Edit. Before you edit a file outside the two agent folders, run the backup block of step 1 with that file's path in the `for` line, and check that it says `Saved`. Then make the changes of steps 2 to 5 that say **You** or that the owner approved, and record them with the command in step 1.
4. Upgrade. Do step 6. The owner restarts Pi.
5. Check. Do step 7, and then step 8.

These rules hold in every step:

- Ask before you delete a file or replace one with an older copy.
- Do not launch subagents between the first edit and the restart, because version 2 runs until then.
- Never write the value of a key, token, or password in a message or in your notes. If a recorded line holds one, replace the value with `…`.
- Run the commands in `bash`, from the root of a project. They follow `PI_CODING_AGENT_DIR`. Where the text says `~/.pi/agent`, use the folder that this variable names, if it is set.
- "No such file or directory" means that the setup does not have that file. Look into every other error.
- Read an agent file in full before you edit it. The fields stand between the two `---` lines at its top. A search also matches the text below them.

## 1. Prepare

Look for the notes of an earlier run:

```bash
cat ~/pi-subagents-migration/notes.md
```

If the file exists, go on from the step that it names. Leave the edits that it lists as they are. A line that is in the backup is from version 2. A line that only the notes have is yours. **Ask** about a line that is in neither.

Save the agent files, once in each project:

```bash
(
	umask 077
	work=~/pi-subagents-migration
	fail() { echo "BACKUP FAILED: $1"; exit 1; }
	mkdir -p "$work/backup" || fail "$work"
	[ -e "$work/notes.md" ] || date '+Migration started %F %T' > "$work/notes.md" || fail "$work/notes.md"
	for item in "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/agents" .pi/agents; do
		[ -e "$item" ] || { echo "Not found: $item"; continue; }
		path=$(cd "$(dirname "$item")" && pwd)/$(basename "$item")
		copy=$work/backup$path
		[ -e "$copy" ] && { echo "Saved before: $path"; continue; }
		new=$(mktemp -d "$work/new.XXXXXX") || fail "$path"
		cp -RL "$item" "$new/copy" && diff -rq "$item" "$new/copy" || fail "$path"
		mkdir -p "$(dirname "$copy")" && mv "$new/copy" "$copy" && rmdir "$new" || fail "$path"
		echo "Saved: $path"
	done
)
```

Stop and tell the owner if a line says `BACKUP FAILED`, or if it says `Not found` for a folder that the owner uses.

Keep `notes.md` up to date. Write down the address of this page, the projects, the questions with their answers, the old value of `PI_ARTIFACT_PROJECT_ROOT`, and the next step. After the edits, add every changed line to the notes with this command, and write down each renamed file yourself:

```bash
(cd ~/pi-subagents-migration/backup && find . -type f | sort | while IFS= read -r f; do diff -U0 "$f" "${f#.}"; done) >> ~/pi-subagents-migration/notes.md
```

For an edit that you make later, add the diff of that file only.

**Ask** the owner:

- Which other projects have a `.pi/agents/` folder, unless the owner told you. If the answer adds one, look there too before you edit.
- Which files and scripts start Pi, and which scripts read its output.
- To let running subagents and verifier runs finish, and to close all other Pi sessions. Do not edit until the owner has answered this one. Version 3 does not deliver the result of a verifier run that version 2 started.

## 2. Choose how each interactive agent runs

List the agents that do not run in the background:

```bash
grep -LE '^(mode:[[:space:]]*background|llm-as-a-verifier:[[:space:]]*true)[[:space:]]*$' "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"/agents/*.md .pi/agents/*.md
```

Skip files that are not agent definitions and agents with `enabled: false`. Outside the Herdr app, the owner's session can no longer launch the others. **Ask** whether the owner wants to watch or type to each one. For an agent with `trust-project: true`, also ask whether to add `flags: --approve` if it runs in the background. A background child ignores `trust-project` and needs that flag to load the project's extensions, settings, and skills.

- To watch or type to the child, leave the file as it is. The owner sets up the app as in [Watch children in the Herdr app](herdr.md) and starts Pi there.
- To run it in the background, set `mode: background`, and add the flag only if the owner approved it, on the `flags` line if the file has one. The child then takes no typed input and ends when its task is done. In a terminal without cmux, tmux, Zellij, WezTerm, or Herdr, version 2 already ran these agents that way.

## 3. Fix the agent definitions

One bad value in one enabled definition stops every agent from loading. List all agent files, and search them for the affected lines:

```bash
ls "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"/agents/*.md .pi/agents/*.md
grep -nEi "^[\"']?(name|message|observ|idle-alert|idle-timeout|timeout|reply-deadline|worktree|skills|inject-skills|extensions|spawning|trust-project|inherit-append-system|flags|cwd)|caller_ping|set_tab_title|PI_SUBAGENT_HERDR_PLACEMENT" "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"/agents/*.md .pi/agents/*.md
ls -d .pi/agent .pi/SYSTEM.md .pi/APPEND_SYSTEM.md .pi/skills/* .agents/skills/*
```

For each `cwd`, also look for a `.pi/agent` folder in the folder that it names. A relative `cwd` starts at the project for a project agent, and at `~/.pi/agent` for the others.

Compare each hit with these tables. Most hits need no change.

### Values that stop every agent

| Find | Change | Who |
| --- | --- | --- |
| An agent named `none`, `all`, `root`, `parent`, `children`, `siblings`, `ancestors`, or `descendants`. Without `name`, the file name counts. | Rename the agent, also in `spawning`, `visible-to`, prompts, and context files. | **Ask** for the new name |
| A field that starts with `message` or `observ`, except `message-to` and `message-from` | Put `# ` in front of the line. Version 2 ignored it. | **You** |
| `message-to`, `message-from`, `idle-alert`, `reply-deadline`, or `worktree`. Every such line is from version 2, unless your notes say that you added it or the owner says so. Do not ask. | Put `# ` in front of the line. The line then does nothing, as in version 2. Without the `#`, version 3 would start to use it. | **You** |
| `timeout-warn-threshold` with a value other than `true`, `false`, or a number from 1 to 99, with or without `%` | Write `false`. Version 2 ignored the wrong value and gave no warning. | **You** |

### Values that stop a launch

| Find | Change | Who |
| --- | --- | --- |
| `skills` or `inject-skills` names a skill of the project, and the agent has neither `flags: --approve` nor, as an interactive agent, `trust-project: true`. The launch fails with `Unknown skill`. | Add `@project` to the list, as in `skills: tdd, migrations, @project`. The child then gets all skills of the project. `@project` does not combine with `all`, so an agent without a list needs one that names its other skills. | **Ask** |
| `skills` names a skill from a package in `extensions` that is not installed. The launch fails with the same message. | Install the package with `pi install <source>`. | **Ask** |
| `PI_SUBAGENT_HERDR_PLACEMENT` is `right`, `down`, `right-stack`, or `down-stack` | Use `same-tab`, the closest value. The owner can no longer choose the direction. Leave `auto`, `tab`, `same-tab`, and `grouped`, which version 3 accepts. | **Ask** |

### Values that now do something else

| Find | Change | Who |
| --- | --- | --- |
| `idle-timeout` without `timeout` | It no longer stops a child that still reacts. It wakes the child instead ([Wake a stuck child](limits.md#wake-a-stuck-child)). To limit the whole run, add a `timeout`. | **Ask** |
| `timeout-warn-threshold` | It now applies only to `timeout`, sends a message, and interrupts nothing. With a `timeout`, it is on at `80%` unless you write `false`. Leave the line. | **You** |
| `caller_ping` in `deny-tools` | If the agent has `spawning`, set `message-to: children`, so that it can answer its own children. Otherwise set `message-to: none`. Neither value lets it ask its parent. | **You** |
| `caller_ping` in `tools` | Replace it with `subagent_message`. Other `tools` lists need no change, because pi-subagents adds the message tools to them. Never leave `tools` empty, because an empty field allows every tool. | **You** |
| `set_tab_title` in `tools` or `deny-tools` | Leave it. It has no effect. | **You** |
| A `.pi/agent` folder (not `.pi/agents`) in the folder that an agent's `cwd` names, or in the project of a project agent without `cwd` | Version 2 used it as the child's Pi configuration folder. To keep that, add `PI_CODING_AGENT_DIR=<full path>` to that agent's `env`. | **Ask** |
| `trust-project: true` or `flags: --approve`, in one of two cases: the project has `.pi/SYSTEM.md` and this agent has no `system-prompt: replace`, or it has `.pi/APPEND_SYSTEM.md` and this agent has `inherit-append-system: true` | Children no longer read these two files. Copy the text that the child needs into the agent's body. | **Ask** |

## 4. Trust the projects that have agents

Skip this step for a project without `.pi/agents/`. The folders `verifiers/` and `criteria/` in it need trust too.

Trust lets Pi run the project's extensions with the owner's permissions. **Ask** the owner to read the project's `.pi/` folder, run `/trust` in Pi, and choose **Trust**. You cannot do this for the owner, and a choice for one session is not enough. [Write an agent](agent-definitions.md#trust-a-project-to-use-its-agents) has the details.

A child does not inherit this trust. An agent with `spawning` that does not trust the project itself, as in step 3, no longer finds the agents in `.pi/agents/`. **Ask** before you add `flags: --approve` to the agent that launches, because it then also loads the project's extensions. If the file has a `flags` line, extend that line. The agents that it launches need no change.

## 5. Update prompts, variables, and scripts

### Prompts

Search the places that hold instructions:

```bash
grep -RnE 'caller_ping|set_tab_title|diff --(staged|cached)' --exclude-dir=node_modules "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"/{agents,prompts,skills,AGENTS.md,CLAUDE.md,SYSTEM.md,APPEND_SYSTEM.md} ~/.agents/skills .pi/{agents,prompts,skills,SYSTEM.md,APPEND_SYSTEM.md} .agents AGENTS.md CLAUDE.md
```

Leave a `git diff --staged` that is not about a verifier run. For an agent with an open question from step 2, edit the body after the answer.

| Instruction in version 2 | Write instead | Who |
| --- | --- | --- |
| A background child calls `caller_ping` when it is blocked | Ask your parent with `subagent_message` (to `parent`, kind `question`). Then call `subagent_wait_answer`. In an agent with `llm-as-a-verifier: true`, remove the instruction, because its attempts cannot ask. | **You** |
| An interactive child calls `caller_ping` | Ask your parent with `subagent_message` (to `parent`, kind `question`). Then end your turn. | **You** |
| The parent resumes a child that pinged | Answer with `subagent_message` and set `reply_to` to the id of the question. Resume the child only when its result says that it needs help. | **You** |
| Any use of `set_tab_title` | Remove the instruction. Nothing replaces the tool. | **Ask** |
| Review a verifier run, or look for its winner, with `git diff --staged` or `--cached` | Keep both steps. First apply the winner's changes with the command from the result, because without it there is nothing to review. They arrive unstaged, so review them with `git status` and `git diff`. Commit only after that review, where the instruction committed before. | **You** |

A background child waits 10 minutes for an answer. [Talk to a running child](messaging.md#let-a-child-ask-its-parent) shows how to change that.

### Environment variables

Search the shell files. Add the files and scripts that start Pi:

```bash
grep -nE 'PI_SUBAGENT_(MUX|ZELLIJ_|RENAME_TMUX_|ENABLE_SET_TAB_TITLE|HERDR_PLACEMENT)|PI_ARTIFACT_PROJECT_ROOT' ~/.bashrc ~/.bash_profile ~/.profile ~/.zshrc ~/.zshenv ~/.zprofile ~/.config/fish/config.fish .env .envrc "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"/agents/*.md .pi/agents/*.md
```

| Variable | What to do | Who |
| --- | --- | --- |
| `PI_SUBAGENT_MUX`, `PI_SUBAGENT_ZELLIJ_*`, `PI_SUBAGENT_ENABLE_SET_TAB_TITLE`, `PI_SUBAGENT_RENAME_TMUX_WINDOW`, `PI_SUBAGENT_RENAME_TMUX_SESSION` | Remove it. It has no effect. | **Ask** |
| `PI_SUBAGENT_HERDR_PLACEMENT` | Change old values as in step 3. | **Ask** |
| `PI_ARTIFACT_PROJECT_ROOT` | Write the old folder in your notes now, for step 8, whatever the owner answers. Then ask to remove the variable. If the owner wants the working files outside [the default folder](reference/settings.md#files), set `PI_SUBAGENT_CACHE_DIR` to a new, empty folder. | **Ask** |

### Scripts

**Ask** before you change a script. One that runs `pi -p` with project agents needs the trust from step 4. One that reads Pi's output or the titles of sessions must expect these changes:

- A result still has the line `Session: <file>`. Take the path from there. The line below it was `Resume: pi --session <file>` and is now `Resume: subagent_resume with this sessionFile`, which is not a shell command.
- `failed (exit 1)` is now `failed after 12s (exit 1)`.
- The session title `[scout] Auth map` is now `(scout) Auth map`.

A `pi -p` parent can now go on while its children run. If a script needs the old behavior, set `PI_SUBAGENT_DISABLE_DURABLE_TURN=1` in it.

## 6. Upgrade

Start this step only after the edits of steps 2 to 5 are made.

1. Run `pi --version`. If it is below 1.5.1, **ask** before you run `pi update`, because the update affects the owner's other extensions.
2. Run `pi list` in each project, and write down the source of pi-subagents and whether it stands under the user or the project packages. For a project that is not trusted, also look in `.pi/settings.json`, because `pi list` leaves its packages out. If the source is a folder on this machine, **ask** how to update it.
3. Install version 3. This also replaces an entry that is pinned to a version 2 tag. For a project package, add `--local` to `pi install` and run both commands in that project.

	```bash
	pi install git:github.com/edxeth/pi-subagents
	pi update git:github.com/edxeth/pi-subagents
	```

4. Run `pi list` again. It shows the folder of the package. The version in that folder's `package.json` must start with 3:

	```bash
	grep '"version"' "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"/git/github.com/edxeth/pi-subagents/package.json
	```

	For a project package, read `.pi/git/github.com/edxeth/pi-subagents/package.json`. If the version does not start with 3, stop here. Tell the owner, and offer to go back.
5. Write in your notes that step 7 is next, with every check and question that is still open. Then **ask** the owner to quit Pi, open a new terminal, start Pi in the same project, and type:

	```text
	Read https://raw.githubusercontent.com/edxeth/pi-subagents/main/docs/migrating-from-v2.md and ~/pi-subagents-migration/notes.md, then go on with the migration at step 7.
	```

	`/reload` is not enough after a Pi update.

To go back, compare each file in `~/pi-subagents-migration/backup` with the file at the same path outside it. **Ask** before you copy a file back, because that also undoes later edits of the owner. Then run `pi install git:github.com/edxeth/pi-subagents@v2.9.2`, with `--local` for a project package, and restart Pi. This does not undo an update of Pi.

## 7. Check the result

First run the searches of steps 2 to 5 and read every line that they print. If a line still has the text that a row marked **You** names, make that edit, also in a file that your notes list. The notes show the lines that changed, not that the file is done. Do not add a line that is there already. An open question does not stop this step.

Checks 1, 3, and 4 send paid model requests, and an agent with a verifier runs several children for one launch. Run only the paid checks that the owner approved in your notes. If an answer is missing, **ask** for those together.

1. Ask the owner to start Pi in each project and send a short message. If Pi shows a warning about an agent definition, fix the file that it names.
2. Ask the owner to open the **Agents** tab of `/subagents` in each project. It must list every agent, the project's agents included.
3. Launch each agent that you changed, with the task "Run no commands. Reply with the word ready." Each one must return a result. An interactive child without `auto-exit: true` returns it after the owner quits Pi in that child.
4. If you replaced `caller_ping` in an agent, launch it and tell it to ask you for a color and to report the answer. The report must contain the color that you sent.
5. Run the searches of steps 2 to 5 once more. Every hit must be a value that version 3 accepts, an edit from your notes, or a choice of the owner.

Tell the owner what you changed, what they declined, what you did not check, and where the backup is. Also tell them:

- **Alt+Shift+S**, **Ctrl+Alt+B**, and **Alt+Shift+J** are new shortcuts. If one is already in use, [change it](reference/settings.md#keybindings).
- If a child session from version 2 cannot be resumed, launch a new child.

## 8. Clean up

Version 2 leaves files behind. First find the folders that version 3 uses. Search the files from step 5 for the same two variables:

```bash
env | grep -E '^PI_SUBAGENT_(CACHE_DIR|LLM_VERIFIER_VENV)='
```

If `PI_SUBAGENT_CACHE_DIR` names one of the folders below, a folder inside one, or a folder that contains one, delete nothing there. It can hold work of children that is on no Git branch.

For each other folder, show the owner what is in it and **ask** before you delete it:

- In `~/.pi/history/`, and in the folder that `PI_ARTIFACT_PROJECT_ROOT` named: the folders `<project name>/artifacts/` and `<project name>/vf-runs/`. Version 2 kept its files there. Never delete a folder called `artifacts` inside a repository, and leave everything else in that folder, because other tools can use it.
- `~/.pi/agent/llm-verifier-venv/`, unless `PI_SUBAGENT_LLM_VERIFIER_VENV` names it.
- `~/pi-subagents-migration/`, once the owner is satisfied. It holds the backup and your notes.
