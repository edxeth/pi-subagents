# Pi Subagents

Pi Subagents extends Pi with named child agents, launches them as separate Pi sessions, and routes child lifecycle and results back to the parent session.

## Language

**Parent session**:
The Pi session where the user or model requests delegation. A parent session owns the visible orchestration state and may receive child results.

**Child session**:
A separate Pi session launched for one subagent task. A child session has its own model context, tools, resources, session file, and lifecycle.
_Avoid_: Worker session unless describing implementation internals.

**Agent definition**:
A Markdown file with frontmatter and body that defines a launchable subagent role. Agent definitions provide defaults such as mode, tools, extensions, skills, model, lifecycle, and session behavior.
_Avoid_: Agent config, role file.

**Launch parameter**:
A value supplied by the parent at the moment it calls a subagent tool. Launch parameters may override some agent definition defaults when the agent definition allows that override.
_Avoid_: Runtime config when referring specifically to a parent tool-call field.

**Child launch plan**:
The resolved launch description for one child session, derived from an agent definition, launch parameter, parent session, and runtime environment. It includes child capability, model, working directory, session behavior, lifecycle, and persisted resume facts.
_Avoid_: Resolved config, launch options.

**Child capability**:
A capability available inside the child session, usually a Pi tool, extension tool, custom tool, skill, or extension. Capabilities are narrowed at launch and should not be broader than the agent definition intends.
_Avoid_: Permission unless discussing security policy rather than available Pi affordances.

**Tool allowlist**:
A child capability policy that names the built-in Pi tools the child is allowed to use. In this project, `tools` is an allowlist surface for built-in tools, not a general policy for every extension tool.
_Avoid_: Whitelist.

**Tool denylist**:
A child capability policy that removes specific tool names from the child session after other tool selection has been applied. In this project, `deny-tools` is intended for extra removals such as protocol tools or selected built-in/custom tools.
_Avoid_: Blacklist.

**Protocol tool**:
A pi-subagents extension tool used for child lifecycle or parent-child communication, such as completing a child or launching nested children. Protocol tools are not built-in Pi tools.

**Extension load policy**:
A child capability policy that controls which Pi extensions are loaded into the child session. Loading an extension and enabling a tool exposed by that extension are related but separate decisions.
_Avoid_: Extension tools when referring to extension packages or files as a whole.

**Implied built-in extension**:
A `builtin:<name>` extension spec that pi-subagents adds to a child's `extensions:` list because the child's effective `tools:` value names a tool that the built-in provides by exact name (`codemode`, `tool_search`, an MCP resource tool) or starts an entry with `mcp__`. A `*` pattern never adds one. It applies only to a child launched with `extensions: none` or an allowlist, and it is expanded once at launch and persisted for resume.
_Avoid_: Auto-loaded extension, default extension.

**Session title**:
The human-readable name shown for a child session in Pi session UI. It is distinct from the subagent machine handle used for routing and process tracking.
_Avoid_: Agent name when referring to display text.

**Child session storage**:
The append-only session file and companion records used to seed, resume, and explain a child session. It is distinct from the child session runtime process.
_Avoid_: Session helper when referring to persisted child session facts.

**Child outcome**:
The completed, failed, cancelled, or needs-input result produced by a child session and routed back to the parent session. It is distinct from live child process state.
_Avoid_: Watch result when referring to parent-visible completion or needs-input facts.

**Parent checkout**:
The Git working tree that the parent session works in. It may itself be a linked worktree created by another tool.
_Avoid_: Source tree, source repo, main checkout.

**Child worktree**:
A separate Git worktree that pi-subagents creates for one child session, so the child's file changes stay out of the parent checkout. It separates files only; paths outside it, the network, and shared services stay shared.
_Avoid_: Sandbox, isolated repo.

**Launch snapshot**:
The content of the parent checkout, as Git records it when a child worktree is created: committed, staged, unstaged, and untracked files, but not ignored files and not the content of untracked nested repositories. The child worktree starts from it, and the child's changes are measured against it.
_Avoid_: Base commit, HEAD.

**Child branch**:
The Git branch that holds a child worktree's work, from the launch snapshot to the end of the child's latest run. It is what a worktree child hands back to its parent.
_Avoid_: Worktree branch, result branch.

**Rescue branch**:
A branch that pi-subagents creates to save a child's work when the child worktree was no longer on its child branch at capture. It is never handed back as a child branch.

**Integration**:
Applying a child branch's changes, measured from its launch snapshot (or, for the latest run of a resumed child, from the previous capture), to the parent checkout. The parent session, another subagent, or the user integrates; pi-subagents never writes a child's changes into the parent checkout.
_Avoid_: Merge, apply-back.

**Subagent tree**:
A top-level session and every child session launched under it, at any depth.
_Avoid_: Team, hierarchy.

**Swarm**:
One `/swarm` run of a top-level session: the lead (that session), its board and the children launched for it. A swarm is on or off per session; its board lives in the session's cache folder, outside the repository.
_Avoid_: Subagent tree when only the children of one `/swarm` run are meant; team.

**Tree member**:
One session of a subagent tree, the top-level session included. A member keeps its identity across resumes of the same session.
_Avoid_: Peer, node, agent when referring to a running session rather than an agent definition.

**Tree message**:
Short plain text that one tree member sends to another while the sender runs. It carries no user authority and is not a child outcome.
_Avoid_: Mail, chat, ping, steer.

**Inbox**:
The place where tree messages for one tree member wait until that member's runtime takes them. Messages for a member that is not running wait there instead of being lost.
_Avoid_: Mailbox, queue.

**Tree directory**:
The folder, in the top-level session's cache folder, that lists the members of one subagent tree and keeps the metadata of every tree message (never the body). It holds no messages: each member's inbox sits beside its session file.
_Avoid_: Registry, tree inbox.

**Member record**:
What one tree member's runtime writes about itself in the tree directory when its state changes: its id, name, agent, inbox, parent, session file, launch-time message rules, and whether it runs. There is no heartbeat; a record whose process is gone counts as exited.
_Avoid_: Heartbeat, presence entry.

**Tree path**:
A member's address made of the names from the top-level session down, such as `root/auth-scout/fixer`. Names are not unique, so a tree path can name more than one member.
_Avoid_: Member path, route.

**Receipt**:
What the sender learns about one tree message: accepted, queued, dropped, or refused. A receipt never states that the receiver read the message or acted on it.
_Avoid_: Delivery confirmation, read receipt, ack.

**Task**:
The work a tree member receives in one piece of new input: its launch task, the task of a resume, or the human's prompt. Observation budgets and needs-attention alerts last for one task; messages count nothing per task.
_Avoid_: Job, turn.

**Run**:
One stretch of a child session's work, from its launch or resume until it ends with one child outcome. One task can span several runs, for example a run that ended with a question and the resume that brings the answer.
_Avoid_: Turn, generation.

**Question**:
A tree message of kind `question` that a child sends to its own parent when it cannot finish without the parent's answer. It replaces the removed `caller_ping` tool. Its run takes the ask-and-end path or the live path.
_Avoid_: Ping, help request.

**Open question**:
A question on the live path that has no answer yet. A member has at most one. A reply with its `reply_to` answers it when the child's runtime shows the reply; an open question at a normal end of the run makes the outcome "needs input".
_Avoid_: Pending question, unanswered message.

**Needs input**:
The child outcome of a run that ended with a question: the parent can resume the child with the answer in the task. The code and the parent's result still call it a ping ("needs help", "requested help").
_Avoid_: Blocked, waiting.

**Ask and end**:
The path of a question whose parent cannot answer while the child runs (a print-mode parent without a durable turn or that does not run this child in its process, a parent in a sync wait for this child, or a parent with no running process). The run ends at once as "needs input", and the question is not sent as a message.
_Avoid_: Ping and exit.

**Live path**:
The path of a question whose parent can answer while the child runs. The question goes to the parent's inbox, the child keeps working, and the answer arrives as a reply message.
_Avoid_: Async question.

**Reply deadline**:
The instant a child stops waiting for the answer to its open question: `reply-deadline` seconds (600 by default) after it asked. Reaching it ends the run as "needs input", as does a parent that has no running process any more while the child waits. It is not a time limit: `timeout` and `idle-timeout` are separate, and a declared wait counts as progress for `idle-timeout` up to this instant.
_Avoid_: Question timeout, wait timeout.

**Declared wait**:
The wait of a child for the answer to its open question, announced to its parent by a record beside its session file (`<session file>.wait`) while the wait lasts: in `subagent_wait_answer`, or with its interactive pane held open. Only a child with an `idle-timeout` writes the record, and the parent's idle clock counts the wait as progress up to the reply deadline, and no further. An open question alone is not a declared wait.
_Avoid_: Idle pause, wait heartbeat.

**Late reply**:
A reply to a question whose run already ended without the answer. It arrives as an ordinary message, marked late in its envelope, and answers nothing.
_Avoid_: Stale answer, expired reply.

**Wake**:
A model turn that a tree message starts in an idle tree member, or the end of a child's wait for its answer (`subagent_wait_answer`) that a tree message causes. Only messages that ask the receiver to act can wake it (a request, a question, the answer to its open question, or a child's note to its parent, which waits for its children); a waking message passes a full delivery window.
_Avoid_: Trigger, interrupt.

**Durable turn**:
The open run of a print-mode (`pi -p` or `--mode json`) parent while children it launched, or background jobs it started, still run: when its model ends a turn, the run waits for the next child report, job exit message or tree message instead of ending, and ends once no child that reports to it and no job is left. It lets a background parent talk with its running children.
_Avoid_: Settle hold, keep-alive.

**Moved job**:
A background job made from a `bash` call that already ran in the foreground, when the session's direct parent (`subagent_message` kind `background`) or the operator (`/jobs`) asked for it, or when the subagent's own idle limit passed while the call ran (ADR 0012): the command Pi's `bash` started goes on, the call returns, and the exit message comes later. It has no process id, no crash record, no leftover report and no log cap; its log is Pi's latest output snapshot; a graceful end of its session stops it, while any forced end of the Pi process (a SIGKILL, also the one pi-subagents itself sends when a subagent it stops does not exit within its grace period, a crash, the OOM killer) can leave the command running, with no crash record (ADR 0011).
_Avoid_: Yield (ADR 0008's rejected automatic move).

**Wake-up**:
The message a child session's own runtime gives its agent when the idle limit passes, after it moved or cancelled what was silent. It names what was silent, for how long, and what was done. Wake-ups are counted per silent command, job or model request.
_Avoid_: Nudge, timeout warning.

**Sign of life**:
The mark a child session leaves while it is active, and each time it handled its idle limit or found that it waits for something legitimate. A parent session stops an idle child only when these marks stop.
_Avoid_: Heartbeat, progress.

**Report phase**:
The last part of a run with a `timeout`: the child's calls are cancelled, further tool calls are refused, and only the final report is left to write. It ends at the time limit at the latest.
_Avoid_: Wrap-up run.

**Background job**:
A shell command a session runs with `exec_command` as its own `bash` call, so its tool call returns at once: its output goes to a log file, and its exit status and the end of its log come back as a message, the way a child's result does. A job ends with its command's end, a stop, its time limit, or the session's end. It keeps a session's tool calls short while another tree member can message it, so those messages reach it. When the session's `bash` is Pi's built-in one, the job runs detached in its own process group with a job guard, and keeps a crash record while it runs; when another extension replaced `bash`, that `bash` runs it, without either.
_Avoid_: Background task, async command, detached process.

**Leftover**:
A process a background job's command left running in the job's process group when its shell exited by itself. The exit message names the leftovers with their pids; `stop` of the ended job ends them, and so does the end of the session, however Pi ends. The job's crash record stays while one lives.
_Avoid_: Orphan (that is a job whose session's process crashed), zombie (a process that has exited and waits to be reaped; never a leftover).

**Job guard**:
A small shell process in a background job's process group that ends the whole group when the session's Pi process is gone, by any cause. While it lives, the group is proven to be the job's. It is never a leftover, and a moved job has none.
_Avoid_: Supervisor (the detached verifier process), watcher.

**Observation**:
A view of a descendant's state and recent steps that the runtime computes without a model call and that an ancestor reads without asking the descendant. A tree member observes only its own descendants, at any depth: members below its children are found through the tree directory. Only the direct parent receives a descendant's needs-attention alerts.
_Avoid_: Monitoring, inspection, summary.

## Example dialogue

Developer: “Can the reviewer child use `bash`?”
Domain expert: “Only if its agent definition includes `bash` in the `tools` allowlist, or leaves tools as `all`. If `deny-tools` includes `bash`, the denylist removes it again.”

Developer: “Should the child session be called `reviewer`?”
Domain expert: “`reviewer` is the agent definition name. The session title should be a readable label such as `(reviewer) API change review`.”

Developer: “Where do we decide which tools, skills, model, and session file the child gets?”
Domain expert: “Those are child launch plan facts. The plan is derived before the child session starts, then projected into CLI args, environment variables, metadata, and roster text.”

Developer: “The worker ran in a child worktree. Is its fix already in my checkout?”
Domain expert: “No. The worker handed back a child branch. Integration is a separate step: the parent applies the branch's changes, measured from the launch snapshot, to the parent checkout.”

Developer: “The receipt says accepted. Did the child read my message?”
Domain expert: “Not necessarily. Accepted means the child's runtime took the tree message from its inbox and will show it at the child's next step. A receipt never says read.”

Developer: “Does `spawning: false` mean no tools?”
Domain expert: “No. It only denies protocol tools for launching or resuming further subagents. Other child capabilities are controlled by tools, extensions, skills, and deny-tools.”
