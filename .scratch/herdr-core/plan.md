# herdr-core backend: full parity with Herdr TUI, and background children in hc terminals

Status: implemented, in final review (branch feat/herdr-core-app-support, base 584c4f26e = local main).

## User decisions (2026-11-11)

- Build on the existing local herdr-core backend (e68a13ccc, 584c4f26e), not PR #33 (parentless app terminals).
- Full parity with Herdr TUI for interactive and background children, "and beyond".
- Placement: labels only; never move the user's focus.
- Background children also run as hidden hc terminals (sub-agents of the parent's terminal).
- Items: live run in the real app; placement and overflow; close child on failed first send;
  stricter Herdr TUI detection (PR #33 rule); leaked HERDR_* guard.
- No upstream feedback draft.
- Live models (thinking high): anthropic/claude-haiku-5-5:high, anthropic/claude-sonnet-5-5:high,
  openai/gpt-6-luna:high, zai/glm-5.3-flash:high (or zai/glm-5.3:high).

## Verified facts (hc 0.1.19/0.1.20, herdr-app 0.1.14)

- `hc run` does not pass the caller env: a terminal gets the core's env plus HC_SCOPE, HC_SESSION,
  HC_TERMINAL_ID, HC_TERMINAL_SOCKET, and TERM_PROGRAM=ghostty, TERM=xterm-256color.
  A core started inside a Herdr TUI pane leaks HERDR_ENV/HERDR_PANE_ID into all its terminals;
  Herdr TUI panes set TERM_PROGRAM=herdr.
- `hc run` JSON: {address, agent, cwd, name, parent, state, turn}. `hc get`: pid, cols, rows,
  labels, parent, die_with_parent, notify, keep, state, exit_code, signal, reason, title, status.
- Exit code 3 = not_found (rm/get of a missing terminal). kill of a finished terminal exits 0.
- A child started with --parent dies with its parent's program unless --outlive-parent.
- `hc send` from inside an hc terminal types raw text into a shell child (no <hc> tags).
- Terminal program pid == pgid == sid; exec keeps it. Group SIGTERM from outside works; hc
  then reports state finished, exit_code 143. `hc wait` and `hc events` report exit_code/signal.
- stdout and stderr are merged in `hc read`; `read --lines N` prints N history lines + screen,
  trailing blank rows trimmed.
- Pi interactive mode reports OSC 7501 status; print mode does not. pi-tui exports formatProgramStatus.
- App placement (live, user's app):
  - labels herdr.space/herdr.tab of the parent's tab: child gets a pane, parent link kept, focus
    unchanged; app appends the block to the tab root container and halves the last block
    (weights 0.5, 0.25, 0.125, 0.125). No direction, no minimum size.
  - herdr.tab=<id the app does not know>: new tab with exactly that id, unnamed, focus unchanged;
    later children with the same id join it.
  - terminal.keep right/down/tab and pane.split move focus (rejected by the user).
  - The app reads only herdr.space and herdr.tab.
  - tab.rename needs the desktop window (herdr-app socket).
- The user's pi-sidebar mod nests by hc `parent` and reads pi-subagents.work.v1 (count:background:expiry).

## Parity gaps found in the local backend

1. No placement policy: PI_SUBAGENT_HERDR_PLACEMENT ignored; no overflow; resume and launch
   coordinator resolve placement only for "herdr".
2. set_tab_title from a child renames the parent's shared tab and space (TUI renames only the child pane).
3. Nested children of a hidden terminal would get no app labels (walk the hc parent chain).
4. Leaked HERDR_PANE_ID in an hc terminal selects Herdr TUI.
5. Outside herdr-core, a stray Herdr TUI server still captures Pi (no HERDR_ENV/HERDR_PANE_ID check).
6. A failed first send leaves an empty child terminal/pane (all backends).
7. Background children are headless processes, invisible in the app.

## Acceptance criteria

- A1 Detection: Herdr TUI is chosen only with HERDR_ENV=1 and HERDR_PANE_ID equal to
  `herdr pane current`; in an hc terminal, HERDR_PANE_ID counts only when TERM_PROGRAM=herdr.
  PI_SUBAGENT_MUX forcing keeps working. No CLI probe added to session start.
- A2 Placement (labels only, no focus change): auto keeps children in the parent's tab while the
  predicted new pane keeps PI_SUBAGENT_HERDR_MIN_COLUMNS/ROWS, then gives each further child a tab of
  its own (as Herdr TUI overflows); tab gives each child its own tab; right/down/right-stack/
  down-stack stay in the parent's tab without size checks (direction is the app's). Agent env and
  resume follow the same precedence as Herdr TUI. Overflow/own tabs get the child title through
  herdr-app tab.rename when the window answers (best effort, traced).
- A3 Child terminals get a readable unique hc --name; nested children inherit app placement from the
  nearest labeled ancestor.
- A4 set_tab_title in a child never renames the shared tab or space; in the top-level Pi it renames
  the tab and space as now.
- A5 A launch whose first command send fails closes the surface it created (all backends), and the
  send error is reported (a close failure is added to it, not swallowed).
- A6 Background children (launch, resume, timeout wrap-up continuation) run inside a hidden hc
  terminal under the caller's terminal when herdr-core is the selected backend: same env as today,
  same exit/stop/timeout/kill/stop-proof semantics (process group = terminal program group), stdin
  prompts preserved, output tail kept, terminal removed after exit, continue policy -> --outlive-parent.
  The work label's background count excludes hosted children. Verifier attempts stay headless.
  A failed hc start falls back to the headless spawn and tells the parent.
- A7 Hosted background children report OSC 7501 status (working/done/error) and their session title.
- A8 README sections updated; focused tests per behavior; npm run verify green; live runs with the
  named models (interactive, background, nested, resume, timeout, overflow, set_tab_title).

## Phases

1. Detection (A1). 2. Interactive placement, names, nesting, set_tab_title (A2-A4). 3. Failed send (A5).
4. Background hosting (A6-A7). 5. README. 6. Live runs. 7. Final checks + review.

## Evidence (2026-11-12)

- Focused suites: test/mux/herdr-core*.test.ts, test/mux/herdr*.test.ts, test/launch/background-host.test.ts,
  test/launch/run-child.test.ts, test/runtime/background-watch-hosted.test.ts, test/tools/hosted-terminal-status.test.ts,
  test/launch/herdr-interactive-launch.test.ts, test/launch/launch-coordinator.test.ts, test/runtime/outstanding-work.test.ts,
  test/tools/title-tool-execute.test.ts, test/runtime/resume-prompt-delivery.test.ts.
- Red-green: detection (3 tests), coordinator herdr-core policy, failed-send close, single SIGTERM (forwardSignals),
  hosted exit grace (2 tests), removed-terminal placement (found live).
- Live (scripts/test-live-herdr-core-pi.mjs, real Herdr app, parent pane 120x40): Haiku 16/16 then 16/16 after the
  removed-terminal fix; Sonnet 17/17; Luna 16/17 once (old positional tab-name check, run not kept), then 17/17 x3
  with the contract check; GLM 5.3 flash 17/17. Baseline on main 584c4f26e with Haiku: 8/17 (no overflow, background
  headless, children rename the shared tab).

## Review round 1 repairs (2026-11-12)

- Start gate in run-child.mjs: a hosted launcher starts the child only after the parent tracked it; fallback is safe.
- Launch keeps the worktree, branch, records and claim when a failed first send cannot prove the child never started.
- Hosted children take only exact terminal identity keys from the core environment.
- auto placement counts every child this session placed in the tab and overflows when the tab holds a pane it did not place.
- hostsBackgroundChildren() agrees with getMuxBackend(); fallback reason reaches launch, resume and completion texts.
- Hosted handle: spawn/error from the launcher's markers, removal independent of the output read, pid check against reused
  addresses; wrap-up reports a failed surface close; hc name clashes retry with a fresh 6-hex suffix.
- Live round 2 (24 checks incl. timeout wrap-up and nesting, hc status events): Haiku, Sonnet, Luna, GLM 5.3 flash 24/24.
  Baseline main 584c4f26e: Haiku 12/24, GLM 12/24. Logs: /tmp/pisub-live2-*.log.
- Found, not fixed (pre-existing, outside this task): with PI_SUBAGENT_ENABLE_SET_TAB_TITLE=1, a child that loads both the
  full extension and src/tools/subagent-done.ts fails to load: both register set_tab_title.

## Review round 2 repairs (2026-11-12)

- A start counts as committed or unconfirmed, never as "not started" without affirmative proof:
  - hosted: the gate opens by renaming a prepared ready file, the one irreversible step; a ready file that is gone counts as
    published whatever the call reported. The handle reports error only on the launcher's spawn-failed marker; otherwise
    spawn on the spawned marker, after the acknowledgement time (5 s), or when the program ended.
  - interactive worktree launch: after a failed first send the launch withdraws its capsule by rename; only a successful
    withdrawal proves no launcher can start the child (run-child.mjs exits when it cannot remove a capsule it read).
- Cancelled before any start report: cancellation, not a failed start.
