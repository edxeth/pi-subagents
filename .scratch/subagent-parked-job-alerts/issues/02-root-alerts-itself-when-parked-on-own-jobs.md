# 02 Root session alerts itself when parked on its own background jobs

Blocked by: 01 (parent alert for a child parked on its background jobs; committed as 341e6ff5e, f1bd3b7bb, 02da1c810)

## Problem

A top-level (root) session whose turn has ended while its own `exec_command` jobs run is woken only by a job's exit message. A hung job never sends one. In print/JSON mode the run stays open (durable turn), so the process never exits. In the TUI the session sits idle. Many unattended sessions now run in headed (TUI) instances, for example in panes nobody watches, so the TUI cannot be assumed watched.

## Decisions (user, 2026-12-18)

- Every root session alerts itself, TUI included. The runtime cannot tell an attended TUI from an unattended one.
- Children never alert themselves (issue 01 and its reviews: a self-wake weakens `idle-timeout`, leaf children have no alert pipeline). Their parent is alerted instead (issue 01).

## Behavior

- **Parked root**: the top-level session (not a subagent) is not in a run, or its run is parked in the durable hold, and at least one of its own jobs runs. Data comes from its own job registry (`src/runtime/background-jobs.ts`), not a state file.
- **Clock and steps**: the same rules as issue 01. The capped silence clock is reset by any activity of the session (a run starting or ending, a message, user input); job output does not reset it. Steps are 1x/3x/9x of the limit. When every running job has a `timeout`, the first step waits for the earliest job deadline plus 60 s (capped at 60 min, never below the limit), measured from the clock's start. The first threshold is pinned once the chain's first alert goes out. One chain per session (session file or id): activity restarts the clock but not the step, as in issue 01; a new session starts a new chain; `/reload` keeps it (versioned slot).
- **Limit**: `PI_SUBAGENT_IDLE_ALERT` in the root's own environment (default 600 s; `0`/`off` turns it off; invalid: off, and the session says so, as today).
- **Budget**: shares the 4 idle alerts per task with the alerts this session gets about its children.
- **Delivery**: the existing attention pipeline (`src/runtime/attention-alerts.ts`): it wakes an idle session (starts a turn), continues a held print run (`continueHeldRun`), waits for the run end when the session is busy, is recorded without a turn after Escape, never waits in Pi's queue. It is never delivered while a job's own exit message is due for the same job (revalidate running jobs right before delivery).
- **Text**: a `subagent_attention` with a new reason (for example `own-jobs`). It says the session finished its turn and waits for its own jobs, so nothing wakes it until one ends. It lists each running job (title, command, running time, output facts as in issue 01: no claim beyond what is recorded). Options: `exec_command` `status` (look) or `stop`; keep waiting if the job should run this long (a server, a watcher, a long build); in a held print run, stopping a job that is not needed lets the run end. It names the next alert or that none comes. The job text is marked as data.
- **Not covered**: a root without the attention pipeline (`PI_SUBAGENT_DISABLE_OBSERVATION=1`, or no spawning tools) gets none; say so in the README.

## Verification

- Unit and property tests beside issue 01's (steps, pinned threshold, deadline from the clock's start, budget sharing, no alert while an exit message is due, no alert during a run, Escape).
- Live: a root scenario (a root starts a `sleep` job longer than a short `PI_SUBAGENT_IDLE_ALERT` and ends its turn) in print mode, plus an `off` control. Run together with issue 01's `parked` scenarios, two model families named by the user.
- README: the idle-alerts section and the `exec_command` section.
- One independent review.
