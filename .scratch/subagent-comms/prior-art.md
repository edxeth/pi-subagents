# Prior art: inter-agent messaging in coding-agent harnesses

Research date: 2026-10-26. Read-only. Clones in /tmp/comms. Nothing was installed, run against real sessions, or posted.

## Source key (all file:line citations use these bases)

| Key | Base URL (commit read) | Version / date |
| --- | --- | --- |
| pl | https://github.com/alvivar/pi-link/blob/767713de21bf/ | pi-link 0.6.0, 2026-10-25 |
| pa | https://github.com/Timur00Kh/pi-agents-talk-to-each-other/blob/e4f162a31c37/ | 0.5.5, 2026-06-29 |
| ic | https://github.com/nicobailon/pi-intercom/blob/02913edcd7b1/ | pi-intercom 0.18.1, 2026-10-22 |
| ns | https://github.com/nicobailon/pi-subagents/blob/d9c5ca29d881/ | main, 2026-10-26 |
| ad | https://github.com/codeaholicguy/ai-devkit/blob/ce64bb1d9272/ | ai-devkit 0.71.0, 2026-10-25 |
| oa | https://github.com/echoVic/orca-agent/blob/c0ea0a172be3/ | main, 2026-10-26 |
| gp | https://github.com/Gentleman-Programming/gentle-pi/blob/7e49247b2e7e/ | gentle-pi 4.3.0, 2026-10-26 |
| cx | https://github.com/openai/codex/blob/970111f6cb62/codex-rs/ | main, 2026-10-23 |
| hd | https://github.com/herdrdev/herdr/blob/5608de060891/ | herdr 0.9.5 docs, 2026-10-24 |
| pr | https://github.com/nicknisi/pi-extensions/blob/964bee7bd216/packages/relay/ | pi-relay 0.6.0, 2026-10-25 |
| pm | https://github.com/nicobailon/pi-messenger/blob/09937ed647a1/ | 0.15.2, 2026-08-27 |

Claude Code docs read on 2026-10-26 (changelog top entry: 2.1.310, 2026-10-23): [teams](https://code.claude.com/docs/en/agent-teams), [cross-session](https://code.claude.com/docs/en/cross-session-messaging), [subagents](https://code.claude.com/docs/en/sub-agents), [tools](https://code.claude.com/docs/en/tools-reference), [changelog](https://code.claude.com/docs/en/changelog).

Pi API terms used below: `pi.sendMessage(msg, {triggerTurn, deliverAs})` and `pi.sendUserMessage(text, {deliverAs})`. `steer` means "inject at the next safe boundary, after current tool calls, before the next LLM call". `followUp` means "after the run ends". Pi docs for these were not re-read; the meanings come from the packages' own comments ([gp] extensions/gentle-agents.ts:1000-1010; [pl] README.md:162).

---

## 1. pi-link (npm 0.6.0; repo alvivar/pi-link)

- **Transport**: WebSocket on 127.0.0.1:9900. First terminal becomes the hub, later ones connect as clients, all traffic goes through the hub ([pl] README.md:541-561; index.ts:36,1197,1205). Reason: no daemon and no config; "try connect, else become hub".
- **Addressing**: free-form terminal names. `name@group` suffix limits who is visible; hub suffixes duplicates (`builder-2`); preferred name is saved in the session and re-requested on resume ([pl] README.md:630-646). Discovery: `link_list`.
- **Delivery**: receiver puts messages in an inbox, flushes after a 200 ms fixed window, up to 20 messages or ~16k chars per batch, then `pi.sendMessage({customType:"link"}, {triggerTurn:true})` ([pl] index.ts:45-47,531-538). If the receiver runs, the batch is steered at the next safe boundary; if idle, it starts a turn ([pl] README.md:162). No "send without waking" option. Delivery is held during a manual compaction. "Sent" means only "handed to the hub connection" ([pl] README.md:164).
- **Request/reply**: none for chat. A reply is an ordinary later `link_send`; "callbacks are conventional" ([pl] README.md:521). Only `link_compact` has a request id, one slot per target, no deadline, no cancel ([pl] README.md:205-256).
- **Loop/flood**: none found beyond batching caps (grep of README, skill, index.ts).
- **Trust**: no authentication; any localhost process can join; groups "isolate attention, not access" ([pl] README.md:517,524). The skill tells the model a link chat is "not a direct prompt from your local user" ([pl] skills/pi-link-tools/SKILL.md:26).
- **Lifecycle**: no offline backlog; absent target is rejected ([pl] README.md:520). Hub exit loses in-flight messages during a 2-5 s race to promote a new hub ([pl] README.md:507-511).
- **Topology**: flat, any-to-any inside a group. No parent/child notion.
- **Tools**: `link_send(to, message)`, `link_list()`, `link_compact(to, instructions?)`.
- **Failure modes**: [issue #2](https://github.com/alvivar/pi-link/issues/2) (2026-08): sender got "Sent" while receiver never woke because `triggerTurn` was off; 6 of 6 callbacks lost. Fixed by always triggering. Lost compaction answers after hub loss are documented ([pl] README.md:248-250).

## 2. pi-agents-talk-to-each-other (Pi package 0.5.5; repo Timur00Kh/...)

- **Transport**: file mailbox under `~/.pi/agent/rooms/<room>/inbox/<agent-id>/<msg>.json`, polled every 1 s; heartbeat 2 s; agent counts as stale after 30 s ([pa] extensions/agent-room/index.ts:11-13; README.md "Storage layout"). Reason (README): no daemon, socket, or DB.
- **Addressing**: agent id `agent-<host>-<pid>`; room name groups agents. A new process gets a new id, so ids do not survive restart ([pa] README.md "Current limitations"). Discovery: `room_list_agents` (status, ctx %, model, cwd).
- **Delivery**: idle target gets `sendUserMessage(text)`. Busy target gets `deliverAs:"steer"` or `"followUp"`; default is `followUp` ([pa] index.ts:496-505). The README says steer "interrupts" the turn. This is an inference, but the Pi mechanism is a boundary steer, not an abort. A separate `abort` control action does cancel the turn ([pa] README.md "room_control_agent").
- **Receipt**: the sender gets "Queued message <id>" only ([pa] index.ts:1193-1222). The receiver deletes the file before injecting it ([pa] index.ts:466-470), so delivery is at-most-once and a crash loses mail. README admits no exactly-once.
- **Request/reply**: none. Prompt text tells the receiver to call `room_send_message` back with its own id ([pa] index.ts:486-494).
- **Loop/flood**: none found.
- **Trust**: no sender auth; any process that can write the room dir can send ([pa] README.md "Safety notes"). The message arrives via `sendUserMessage`, so it is a user-role message with no "this is a peer" statement (inference from the Pi API; the injected text has only a header). Control actions (compact, abort, read history, summarize) need a per-agent `/room control on` flag stored in a plain file.
- **Lifecycle**: messages to offline agents sit in the inbox until read; stale agents are filtered from listings. `reload` and `new_session` actions are deprecated because Pi does not run slash commands from injected messages.
- **Topology**: flat room. README: "No tree/fork orchestration yet."
- **Tools**: `room_whoami`, `room_list_agents`, `room_send_message(to, message, delivery?)`, `room_control_agent`, `room_read_agent_history`, `room_summarize_agent`.
- **Complaints**: no issues found; the limits above are self-documented.

## 3. "pi intercom" (nicobailon/pi-intercom 0.18.1 and forks)

Search found one primary package and many forks: `pi-intercom` (nicopreme/nicobailon), `@comput/pi-intercom` (coordinator plus workers), `@ctliz/pi-intercom` and `@dataforxyz/agent-intercom-pi` (cross-harness: Codex, Claude Code, OpenCode), `pi-intercom-rp` (duplex), `@tinoy/pi-intercom-broadcast`, `opencode-pi-intercom`, `pi-intercom-review-pair`, and `@nicknisi/pi-relay` (entry 11). Below is the primary package.

- **Transport**: local broker process, Unix socket (named pipe on Windows), 4-byte length-prefixed JSON; broker auto-spawns with a lock file and exits 5 s after the last client leaves ([ic] README.md:609-641,662). Reason: simple local IPC, no ports.
- **Addressing**: session id (trusted key), optional name, `cwd` filter, `@machine` suffix for cross-machine. Ambiguous names fail; one live process per id (`E_SESSION_HELD`) ([ic] README.md:643-645). Roster via `action:"list"`, which can include Herdr pane location.
- **Delivery**: idle target gets `triggerTurn`; busy target is steered, or with `busyDelivery:"human-first"` one peer message per turn waits behind human input ([ic] README.md:146; index.ts:1325-1348). Shared idle-wake reservation stops two extensions waking one idle session at once ([ic] idle-wake.ts:1-34, shared with pi-subagents).
- **Receipts**: states `queued`, `receiver_received`, `acknowledged`, `injected`, `cancelled`, `superseded`, `expired`. `socket_delivered` is reported only after the receiver confirms within 5 s; otherwise `delivery:"unknown", retryable:true` ([ic] README.md:249-251). Duplicate ids are injected at most once.
- **Request/reply**: `send` is fire-and-forget; `ask` blocks (10 min default, [ic] config.ts:7) and returns the reply as the tool result. Only one pending ask per session ([ic] README.md:420). `reply` needs the ask context or a unique pending ask. Timeout is not cancellation; `cancel`, `supersedes`, `retryOf` are explicit ([ic] README.md:253). Late replies to a gone asker are queued in a bounded mailbox (24 h, 256 messages, in memory) ([ic] broker/broker.ts:43-45).
- **Deadlock**: broker refuses an ask when the target already waits on the sender (`E_MUTUAL_ASK`) ([ic] broker/broker.ts:792-797). It checks only the direct reverse edge, so 3-party cycles are not caught (inference from the code). During a turn started by an inbound ask, `send` to a different non-reply target is refused ([ic] README.md:239-241).
- **Loop/flood**: per-connection token bucket, 240 burst, 120/s refill, socket destroyed on overflow ([ic] broker/broker.ts:36-37,362-369); frame-size cap; liveness heartbeat 30 s, broker drops silent clients after 3 intervals ([ic] README.md:637-639).
- **Trust**: local user only; `peerUid` reserved but unset; client cwd/model/status are "display metadata, not authentication" ([ic] README.md:647). Cross-machine senders are labelled "unverified cross-machine" ([ic] index.ts:1325-1335). Reply authority never comes from cwd or project hierarchy ([ic] README.md:239; issue #117).
- **Lifecycle**: mailbox for disconnected named sessions; `stableId` pins an id across relaunch; `ask` to an offline target fails at once.
- **Topology**: any-to-any, plus a child-only `contact_supervisor` tool that exists only when pi-subagents sets `PI_SUBAGENT_ORCHESTRATOR_TARGET`, `_RUN_ID`, `_CHILD_AGENT`, `_CHILD_INDEX` ([ic] README.md:288-300; index.ts:2335). Reasons: `need_decision` (blocking ask), `interview_request` (structured), `progress_update` (fire and forget).
- **Tools**: `intercom(action: list|list-cwd|send|ask|handover|reply|pending|status|cancel, to, message, replyTo, messageId, supersedes, retryOf, cwd, attachments, ...)`; `contact_supervisor(reason, message, interview?)`.
- **Complaints** (all closed): #133 messages lost during receiver compaction; #157 `socket_delivered` for a stale socket, never injected; #172 queued reported as delivered, silent drops; #167 stale reply contexts mis-route bare `reply`; #168 unbounded broker write queue grew to 5.97 GB; #117 CWD-root treated as reply target. See https://github.com/nicobailon/pi-intercom/issues.

## 4. ai-devkit cross-agent skill (codeaholicguy; skill `agent-communication`)

X post: https://x.com/codeaholicguy/status/2063216126717252071 (2026-06-06, a video; replies add `npx ai-devkit@latest skill add codeaholicguy/ai-devkit agent-communication --global`). Repo: https://github.com/codeaholicguy/ai-devkit.

- **Transport**: terminal keystroke injection. tmux uses `load-buffer` plus `paste-buffer` plus `send-keys Enter`; WezTerm, Ghostty, iTerm2, Apple Terminal have backends ([ad] packages/agent-manager/src/terminal/backends/tmux.ts:40-56; TtyWriter.ts). Reason: works with any harness that has a TTY (Claude Code, Codex, Gemini, Copilot, OpenCode, Pi).
- **Addressing**: agent name from `ai-devkit agent list --json`; partial matches allowed; exact name advised ([ad] skills/agent-communication/SKILL.md).
- **Delivery**: it is plain typed input. If the target is not idle/waiting it warns "Sending anyway" ([ad] packages/cli/src/services/agent/agent.service.ts:259-266). No steer vs follow-up choice; the harness decides.
- **Request/reply**: `send --wait [--timeout ms] [--json]` polls agent status every 2 s and reads the target's session JSONL until it returns to waiting/idle with new assistant output; default 10 min ([ad] agent.service.ts:148-227,616-620). The reply is the next assistant message, not an addressed reply. No cycle detection; caller blocks a shell command, not a model turn.
- **Loop/flood**: none. The orchestration skill relies on the lead to poll and "avoid duplicate follow-ups" ([ad] skills/agent-orchestration/SKILL.md).
- **Trust**: none; the text looks like user input. Docs warn same-folder agents can mix up sessions, so use one worktree per agent (docs/17-multi-agent-orchestration.md).
- **Lifecycle**: needs a live TTY agent. Docs list start-then-assign races (name dropped if `list` runs during start).
- **Topology**: flat; any process can send to any listed agent; `--group` fan-out with no wait.
- **Tools**: CLI `agent list|detail|send|start`; skills `agent-communication`, `agent-management`, `agent-orchestration`.

## 5. orca-agent ADRs (echoVic/orca-agent)

- **Finding**: no ADR in this repo covers cross-session messaging. ADRs 0003-0007 cover turn, generation, and cancellation ownership ([oa] docs/architecture/adr/). I could not find the specific @echo_vic reply that names the three problems; `bird search` returned related posts only (e.g. https://x.com/echo_vic/status/2109710404876198292: "The id did not cross", and https://x.com/echo_vic/status/2099332707381542954 on terminal-state ownership). The rules below are the ADR text that matches each problem.
- **Rule 1, one terminal event per logical turn, from the generation that completed it**: a generation's raw `session.completed` is held until its outcome is known. If resume replaces the generation, its terminal record and cancel errors are discarded; the logical turn emits one final terminal event from the current generation ([oa] ADR 0004 lines 46-51). Logical-turn completion is written exactly once after the final generation joins ([oa] ADR 0005 lines 343-347).
- **Rule 2, cancellation scope**: an interrupt cancels only the current generation and never resets its token; resume is a command applied after the cancelled generation has returned and been joined, with a fresh scope and generation number ([oa] ADR 0004 lines 26-31; ADR 0003 lines 21-28). A wait cancelled by its caller returns `WaitCancelled`; a terminal committed before the cancel still wins and returns `Terminal` ([oa] docs/superpowers/specs/2026-08-09-tui-terminal-wait-cancellation.md:70-75). "Target finishes its own committed steps" matches ADR 0007: continuation terminal state is committed before task terminal state, and unknown-side-effect tools become `Indeterminate`, not replayed ([oa] ADR 0007 lines 32-43). I found no ADR sentence worded exactly "target finishes its committed steps"; this is my reading.
- **Rule 3, pending ids belong to an execution**: permission, user-input, and MCP waiters get generation-scoped ids; cancel removes the waiter before the worker is joined; a response with an old id is rejected; replies must present the exact `GenerationFence` captured at request creation ([oa] ADR 0004 lines 41-44,72-80; ADR 0005 lines 325-337). Clients must echo the id and never synthesize one.
- **Other fields**: not applicable. The runtime is single-process; there is no peer transport, no topology, no tool surface for messaging. Orca's subagent depth is 1 in the early MVP doc ([oa] docs/subagent-interaction.md, marked historical).

## 6. gentle-pi (4.3.0)

Gentle-pi has two messaging features. Source: [gp] extensions/gentle-agents.ts, lib/agents-messaging.ts, lib/agents-runner.ts, lib/session-messaging-grants.ts, docs/gentle-shell.md:275-281.

**6a. Parent and subagent** (the closest match to the pi-subagents need):
- **Transport**: Node child-process IPC channel (`stdio` includes `"ipc"`, `process.send`) between a parent and each direct child ([gp] lib/agents-runner.ts:614; extensions/gentle-agents.ts:505). Steering a child sends `{type:"steer"}` on the child's RPC input ([gp] lib/agents-runner.ts:518-523).
- **Addressing**: task id for parent to child; child to parent is implicit (its one IPC parent). The parent can reply only to its own child ([gp] docs/gentle-shell.md:281).
- **Delivery**: child to parent uses `sendMessage(..., {deliverAs:"steer", triggerTurn:true})` for a busy parent, because `followUp` drains only when the run loop stops and delayed content "when the whole run ends" (issue #867 in code comment) ([gp] extensions/gentle-agents.ts:1000-1010). A parent that is busy without a run (compaction) holds the message. Idle parent: content stored, then one coalesced wake. Receipts: notification gets an ACK within 2 s (`CHILD_MESSAGE_TIMEOUT_MS`); ACK means "accepted for delivery", not read ([gp] lib/agents-messaging.ts:1-7).
- **Request/reply**: `subagent_parent_message(kind:"query")` waits for one strictly correlated `subagent_reply`; 30 s timeout; at most 4 pending queries per child; disconnect, timeout, stop and send failure each settle a request exactly once ([gp] lib/agents-messaging.ts:6-7; lib/agents-runner.ts:757-775; docs/gentle-shell.md:281). Child never blocks forever.
- **Loop/flood**: 8 KB message cap, 8 in-flight notifications, 4 in-flight queries ([gp] lib/agents-messaging.ts:1-7).
- **Trust**: bounded well-formed text; no peer transport, offline delivery, retries, or broadcasts ([gp] docs/gentle-shell.md:281).
- **Tools**: `subagent_parent_message(message, kind?)`, `subagent_send_message(task_id, message)`, `subagent_reply`, `subagent_continue` (resume a finished task in its own session), `subagent_cancel`.

**6b. Cross-orchestrator (session to session)**:
- **Transport**: Unix-domain sockets in a profile-hashed private temp dir (named pipes on Windows); presence records in the profile dir ([gp] docs/gentle-shell.md:276).
- **Delivery**: incoming becomes `sendMessage(..., {deliverAs:"followUp", triggerTurn:true})` with text "Session message from <id> (correlation <id>)" ([gp] extensions/gentle-agents.ts:768). "Message queued" is not delivered or read ([gp] README.md:363).
- **Trust**: every outbound message needs interactive human consent (Allow once / Allow for this session / Deny), a 8-512 byte `reason`, an 8 KB cap, escaped preview, and fails closed without UI, even after a grant ([gp] lib/session-messaging-grants.ts:3-4,64-120; odd/tasks/feat-1364-cross-orchestrator-consent.md). Consultation results are `ownerReply:false, authority:none` ([gp] docs/gentle-agents-activity.md:129,222).
- **Not supported**: cross-session queries, offline queue, retries, broadcast.
- **Tools**: `orchestrator_session_id`, `orchestrator_list`, `orchestrator_send_message`, `orchestrator_consult`.

## 7. Claude Code agent teams and messaging (v2.1.310)

Sources: [teams](https://code.claude.com/docs/en/agent-teams), [cross-session](https://code.claude.com/docs/en/cross-session-messaging), [subagents](https://code.claude.com/docs/en/sub-agents) ("Subagent names", "Resume subagents", "What loads at startup"), [tools](https://code.claude.com/docs/en/tools-reference). Agent teams are experimental and off by default (`CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`).

- **Transport**: teams use a JSON mailbox file per agent, `~/.claude/teams/{team}/inboxes/{agent}.json`; a send counts as sent only when the file write succeeds; malformed entries are removed. Shared task list in `~/.claude/tasks/{team}/` with file locking for claims ([teams] "Architecture"). Sessions on one machine use a per-session Unix socket (named pipe on Windows) with `CLAUDE_CODE_MESSAGING_SOCKET`; other machines go through Anthropic servers via Remote Control ([cross-session] "Message sessions on other machines", "The session's inbox socket").
- **Addressing**: teammate name set by the lead; any teammate can message any other by name ([teams] "Context and communication"). Subagents get a name only if Claude passes `name`; the name works as a `SendMessage` `to` value. `SendMessage` refuses a name that now points to a different agent than earlier in the conversation and tells Claude which agent holds it; the agent id still reaches the old one ([subagents] "Resume subagents"). A subagent gets a **sibling roster** snapshot (main plus other named agents) at start, only if it has `SendMessage` ([subagents] "What loads at startup"). `ListAgents` / `/list-agents` list subagents, teammates, local sessions, cloud sessions.
- **Delivery**: receiver reads a message "between tool calls during an active turn, so a running tool is never interrupted"; idle receiver starts a new turn ([cross-session] "Message delivery"). Messages to a finished subagent resume it in the background with its history; a subagent stopped by the user does not auto-resume ([subagents] "Resume subagents"). Idle notification: a teammate that stops notifies the lead with its final answer; API errors are reported the same way ([teams] "Context and communication"). `notify_when_idle` (one-shot, 12 h expiry, main conversation only, local sessions only) gives an idle notice without polling ([cross-session] "Get a notice when another session goes idle"). Hooks: `TeammateIdle`, `TaskCreated`, `TaskCompleted` can veto with exit code 2.
- **Request/reply**: no blocking call. Messages are async; the lead gets results as notifications. A subagent that resumes another agent waits for the result before finishing, and the resumed agent reports back to the resumer ([subagents] "Resume subagents"). No deadlock rule is documented.
- **Loop/flood**: receiver throttles repeats per sender, drops identical repeats in a short window, queues at most 50 messages ("a message loop between two sessions therefore stops on its own"); sender refuses bursts and messages near 1M characters ([cross-session] "Limitations"). Held-message queue max 100 ([cross-session] "Control inbound messages"). Changelog: silent drops now reported to the sender.
- **Trust**: receiving Claude is told the message is from another session, not the user; it cannot approve prompts, change permissions or CLAUDE.md; slash commands are plain text; permission prompts still fire. Never ask a peer for an action your own session was denied ([cross-session] "How a session treats an incoming message"; [teams] "Messages between agents"). Auto mode classifier reviews each inter-agent message before delivery. `crossSessionInbound` = accept / hold / refuse; default depends on permission-mode class. A subagent treats its launcher's messages as normal task direction, but no agent message counts as user approval ([subagents] "Resume subagents").
- **Lifecycle**: in-process teammates are not restored by `/resume` or `/rewind`; the lead may message teammates that no longer exist ([teams] "Limitations"). A message to a non-running in-process teammate revives it in the same session. Team config removed at session end; task dir stays. Offline Remote Control target: queued until reconnect, result says so (changelog).
- **Topology**: one team per session; teammates cannot spawn teammates ("no nested teams"); lead is fixed. Subagents may nest, default 3 layers below main ([subagents] nested subagents; `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH`), and the panel shows the tree. In-process teammates cannot run background subagents. Teammates start with the lead's permission mode.
- **Tools**: `SendMessage(to, message, summary?, notify_when_idle?)`, `ListAgents`, `Agent(name, ...)`, `TaskCreate/Get/List/Update`; structured protocol messages `shutdown_request`, `plan_approval_response` stay inside a team. Deny rules on `SendMessage`/`ListAgents` turn it all off.
- **Complaints** (from changelog): fixes for stale name lookup after restart, teammate permission request answered twice when the leader mailbox was locked, task status lag, a final answer missing from the idle notice, an offline target shown as delivered.

## 8. OpenAI Codex multi-agent tools (openai/codex @970111f, 2026-10-23)

Two generations of tools exist. Official docs ([developers.openai.com/codex/subagents](https://developers.openai.com/codex/subagents)) describe behavior only; tool names come from source ([cx] core/src/tools/handlers/multi_agents_spec.rs).

- **V1** (feature `multi_agent`, default on): `spawn_agent`, `send_input(target, message|items, interrupt?)` ("interrupt=true to redirect work immediately"), `resume_agent(id)`, `wait_agent` (per-agent final status, timeout, notification on completion), `close_agent` (closes descendants too) (spec lines 92,193,275,292,346). Default depth 1, 6 threads ([cx] core/src/config/mod.rs:258,268). Targets are thread ids.
- **V2** (feature `multi_agent_v2`, stable but default off, [cx] features/src/lib.rs:1532-1535): `spawn_agent(task_name, message, fork_turns?, ...)`, `send_message(target, message)` ("delivered promptly. Does not trigger a new turn"), `followup_task(target, message)` ("trigger a turn if it is idle; if running, deliver at message boundaries or after the pending tool call"; non-root targets), `wait_agent(timeout_ms)` (mailbox wait), `list_agents(path_prefix?)`, `interrupt_agent(target)` (spec lines 142,222,255,305,325,370).
- **Transport**: in-process. Per-agent mailbox of `PendingAgentMessage` with a watch channel; queue-only mail is kept while a session is unloaded and moved on eviction ([cx] core/src/agent/control/mailbox.rs:1-2,35-79). Two modes: `QueueOnly` and `TriggerTurn` ([cx] core/src/agent/types.rs:59-63).
- **Addressing**: canonical tree paths. A child of `/root/task1` named `task_3` is `/root/task1/task_3`; relative or canonical names resolve against the caller's path; an agent under `/root/task2` can reach it only by the canonical name ([cx] multi_agents_spec.rs:801-806; core/src/agent/control/target.rs:45-60). `list_agents` shows live agents in the root tree.
- **Receipt**: `send_message` and `followup_task` return empty text; no delivery state is shown to the model ([cx] multi_agents_v2/message_tool.rs:100). Mail receipt emits telemetry only.
- **Request/reply / waiting**: no correlated request. `wait_agent` v2 returns only a summary of which agents have updates or a timeout; contents arrive as messages. Bounds: default 30 s, min 10 s, max 1 h; wait also ends when the user steers input ([cx] core/src/config/mod.rs:259-263; spec:305-306). Waiting is on the mailbox, not on a target, so A-waits-on-B-waits-on-A cannot form a hard lock; each wait times out.
- **Loop/flood**: concurrency cap (V2 default 4 per session), depth cap; no per-sender rate limit found.
- **Trust**: inter-agent content is rendered `Message Type: MESSAGE|NEW_TASK / Task name / Sender / Payload` with role `assistant` ([cx] core/src/context/inter_agent_message.rs:52-70). Authority framing: none found in this file.
- **Lifecycle**: `close_agent` closes descendants; completed agents still count toward the thread limit until closed. `interrupt_agent` rejects root and self targets, never reloads an unloaded agent ([cx] core/src/agent/control/interrupt.rs:3-4). Each session gets stable `/root/<uuid>` identity on cold resume.
- **Topology**: any agent in the root tree can address any other by path ([cx] multi_agents_spec.rs:801-806). Spawned agents "can send you and other running agents messages".
- **Extra**: `ext/agent-message-board`, a SQLite channel board (read/write ACL per runtime, not inherited by spawn) for shared discussion ([cx] ext/agent-message-board/README.md).

## 9. Herdr (herdr.dev, 0.9.5)

Docs: https://herdr.dev/docs/agent-automation/ ; skill file [hd] skills/herdr/SKILL.md.

- **Transport**: Herdr server local socket plus CLI/JSON API; text goes into the pane as one bracketed-paste plus Enter submission ([hd] skills/herdr/SKILL.md:145). `--machine` forwards over SSH to a saved machine (SKILL.md:91-101).
- **Addressing**: pane id (`w1:p1`) or agent name `[a-z][a-z0-9_-]{0,31}`, unique among live agents; the name follows the pane's current occupant and is cleared on exit; names and ids are per server (SKILL.md:57,91).
- **Delivery**: `herdr agent prompt <name> "<text>" [--wait] [--timeout ms]`. Rejects a target at an approval dialog with `agent_blocked` before sending any input. Success means "written", not "turn started" (SKILL.md:145).
- **Wait**: `--wait` waits for first settled state (`idle`, `done`, `blocked`). From a non-working state it must see `working` or `blocked` within 5 s or returns `agent_prompt_stalled`; caller timeout includes submission; no timeout means indefinite (SKILL.md:147,155). Wait tracks lifecycle state, not one turn: "if the agent is already working, completion of the active turn may satisfy it". `agent wait --until blocked` for state-specific waits. Timeouts do not prove non-delivery: "do not blindly submit it again".
- **Loop/flood and deadlock**: none; human or agent polls. Skill rule: only use when the user explicitly mentions Herdr; check `HERDR_ENV=1` (SKILL.md:3,10-16).
- **Trust**: no framing; prompt is typed input. Agents may only touch their own panes unless the user asked (SKILL.md:206-214).
- **Topology**: any pane in the server; agent start needs an existing shell pane.
- **Tools**: CLI `agent start|list|get|read|prompt|wait|send-keys`, `pane run|wait-output|read`.

## 10. Extras

**10a. nicobailon/pi-subagents native supervisor channel** (a different project from this repo, judging by its layout) [ns]:
- **Transport**: file channel per child: `<tmp>/supervisor-channels/<runId>-<agent>-<childIndex>/{requests,replies}/<uuid>.json`, atomic writes, dirs 0700, 64 KB cap, child polls the reply file every 250 ms ([ns] src/intercom/native-supervisor-channel.ts:24-29,124-134,191-208). No broker; intercom install not needed (docs/configuration.md:613).
- **Child to parent**: `contact_supervisor(reason: need_decision|interview_request|progress_update, message, interview?)`; blocking asks time out at 10 min and the owning parent extends the deadline while it holds the notice ([ns] :182-189,210-265). Parent answers with `subagent_supervisor(action: list|pending|status|reply, to, message, replyTo)` ([ns] :104-111,652). Parent wake uses `triggerTurn:true` through a `ParentWake` that holds wakes after a user abort until the next run ([ns] :859-876; src/shared/parent-wake.ts).
- **Parent to child**: `subagent({action:"steer", id, message, options:{mode: steer|follow_up|auto, index}})` waits up to 3 s for a correlated receipt (`delivered|scheduled|pending|partial|recovered|failed`; delivered = child consumed it); `resume` revives finished children from their session file; steering ledger keeps 20 requests ([ns] docs/tool-reference.md:374-407).
- **Topology**: parent to direct child only; depth default 2, `allowedAgents` narrows who may launch whom ([ns] docs/configuration.md:563; docs/agents.md:453). No sibling path.

**10b. @nicknisi/pi-relay 0.6.0** [pr]: brokerless file mailbox keyed by hash of cwd and session id, so `pi -c` resumes the same address. Receiver detaches the inbox into a durable claim and acks each letter after the session accepts it; sender sees `delivered` (exact ack), `queued`, or `uncertain`. `ask` blocks 120 s; `reply` requires `replyTo` (inference of a single pending ask was removed on purpose); late replies become ordinary messages. Loop breakers: identical text from a sender within 10 s dropped, >8 messages per 30 s refused, backlog of 50 refuses new mail. Every delivery states the peer carries no authority. Injection uses `deliverAs:"steer"` plus `triggerTurn:true`; `wake:false` letters do not start a turn, and asks are never quiet. Presence watch and `@alias` claims included (README.md "Semantics").

**10c. pi-messenger 0.15.2** [pm]: shared-room file registry in `~/.pi/agent/messenger/`; messages wake receivers with `triggerTurn:true, deliverAs:"steer"`; broadcast to all; file reservations enforced by blocking write/edit in a `tool_call` hook; stuck detection from heartbeats; crew workers get an inbox message to stop, then SIGTERM after a grace period (README.md:61-76,407-416). Last commit 2026-08-27.

---

## Cross-cutting lessons for tree-shaped parent/child/sibling messaging

1. **Separate "queued", "injected", and "delivered", and never print "sent" for the first.** pi-link #2 (6 of 6 callbacks lost), pi-intercom #157/#172, and Herdr's "written is not started" all come from one receipt state. pi-intercom (receiver-confirmed within 5 s, else `unknown, retryable`), pi-relay (delivered/queued/uncertain), gentle-pi (ACK = accepted), Claude Code ("Not sent", queued-until-reconnect) show the fix. Supported by: 1, 3, 6, 7, 9, 10b.
2. **Use steer plus turn-trigger for live messages; use follow-up only for work that can wait.** gentle-pi documents that `followUp` drains only when the run stops. pi-agents defaults to `followUp`, so a busy peer sees mail late. Claude Code reads between tool calls. A shared "one wake per idle session" reservation prevents the `Agent is already processing a prompt` race ([ic] idle-wake.ts; [ns] parent-wake.ts). Hold wakes after a human abort. Supported by: 3, 6, 7, 10a, 10b, 10c.
3. **Carry sender identity and a no-authority statement in the envelope, set by the runtime, not typed by the sender.** Claude Code and pi-relay state that peer text cannot approve, change config, or run slash commands. pi-agents injects peers as user messages, and Codex renders them as `assistant` role with no authority text. Orca's "the id did not cross" argument says provenance must travel in the envelope. Do not infer authority from cwd or hierarchy (pi-intercom #117). Supported by: 3, 5, 7, 10b; counter-examples 2, 8.
4. **Correlate every request with an id, bound the wait, and make each request settle exactly once.** gentle-pi: 30 s, 4 pending per child, one correlated reply; pi-intercom: 10 min, one pending ask, explicit `replyTo`; pi-relay: 120 s, `reply` needs `replyTo`; ns: 10 min, extendable. A late reply becomes an ordinary message, not a wake-up. Supported by: 3, 6, 10a, 10b.
5. **Refuse wait cycles structurally, and prefer waiting on the mailbox over waiting on a peer.** pi-intercom refuses ask A to B while B waits on A (direct edges only). Codex v2 `wait_agent` waits on the mailbox with a timeout, so no peer lock exists. A tree design should refuse an ask to any ancestor-chain member that is waiting on the asker, and cap depth of nested blocking asks. Supported by: 3, 8, 6.
6. **Scope pending replies and terminal events to the execution that created them.** Orca ADR 0004: ids carry a generation fence; stale replies are rejected; one terminal event per logical turn. pi-intercom #167 is the failure (stale reply contexts). Claude Code's name-to-agent check and gentle-pi's "settle once" are the same idea. For child resume: tag each request with the child run/generation id and drop or demote replies from an older one. Supported by: 5, 3, 6, 7.
7. **Make cancel mean "stop waiting", and do not claim it undoes work.** pi-intercom: `cancellation_requested` for an injected message, dropped only if still held; timeout is not cancellation. pi-link: no remote cancel. Orca: a terminal committed before the cancel wins. Codex: `interrupt_agent` leaves the agent available. Supported by: 3, 1, 5, 8.
8. **Flood protection must be structural and on both sides.** Claude Code (receiver throttles per sender, dedupes identical repeats, queue 50, sender refuses bursts), pi-relay (10 s dedupe, 8 per 30 s, backlog 50), pi-intercom (token bucket; but #168 shows an unbounded write queue), gentle-pi (size and in-flight caps). pi-link, pi-agents, and Herdr have none. Supported by: 7, 10b, 3, 6.
9. **Name agents with stable, tree-aware ids, and check that a name still means the same agent.** Codex: canonical `/root/a/b` paths with relative resolution. Claude Code: name resolves, agent id is the escape hatch, stale-name refusal, sibling roster snapshot. pi-agents ids die with the pid; Herdr names vanish when the pane occupant changes. Supported by: 7, 8, 2, 9.
10. **State the topology policy explicitly and start narrow.** gentle-pi and pi-subagents-native: parent to direct child only, only the current parent replies. Claude Code: any named agent in the session, teammates cannot spawn teammates, depth cap 3. Codex: any-to-any by path but no followup to root, no interrupt of root or self, depth 1 by default. For arbitrary-depth trees, the least risky default is parent and direct child live, sibling via the parent or an opt-in roster, and a depth cap. This is a recommendation, not a finding. Supported by: 6, 10a, 7, 8.
11. **Decide durability per state.** At-most-once unlink-before-inject (pi-agents) loses mail on a crash; claim-then-ack (pi-relay) does not; in-memory 24 h mailbox (pi-intercom) dies with the broker; none (pi-link) fails fast. Claude Code and gentle-pi revive finished children on message or `subagent_continue`; Codex keeps queue-only mail for unloaded agents. Supported by: 2, 10b, 3, 1, 7, 6, 8.

## Gaps and uncertainty

- Item 5: the exact X reply was not found, and no orca ADR covers peer messaging; see section 5.
- Pi's `deliverAs` semantics were taken from package comments, not from Pi's docs.
- Codex V2 is off by default; I did not verify which tool set current Codex releases ship to users.
- I did not run any package; all behavior is from reading source and docs.
