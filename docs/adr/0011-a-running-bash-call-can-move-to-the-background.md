# A running bash call can move to the background

Status: accepted (2026-12-07)

A subagent stuck in a long `bash` command reads its parent's `note` or `request` only after the command ends, and `interrupt` stops the command. Neither lets a command that should finish (a build, a test suite) go on while the child does other work. ADR 0008 rejected a `bash` that moves a long command to the background by itself.

Decision: a `bash` call that runs in the foreground can be moved into a background job without stopping the command, on request only, never by itself and never on a time budget:

- by a subagent's direct parent, with `subagent_message({ kind: "background" })`; the rules of `interrupt` apply (only the direct parent sends it, the child drops it from anyone else, an older child drops it as unreadable);
- by the operator, from the `/jobs` overlay, for this session or a direct child; a deeper member is shown read-only.

The call is handed over at the level of `execute`: pi-subagents' own `bash` (ADR 0008) wraps every ordinary call around Pi's built-in `execute` with an inner abort controller and a registry entry (`src/runtime/foreground-bash-calls.ts`, `src/tools/movable-bash-call.ts`). Unmoved calls run Pi's code unchanged; the wrapper adds no file, no timer and no update callback (Pi 1.8.0 gives every call it runs one: the agent loop and the nested-call runner of codemode).

## The single owner, and the commit order

Each command has one owner that reports it: the call's own result or error until a move commits, the job after it. The state changes `foreground → settled` or `foreground → moved` in synchronous steps; a settle after a move goes only to the job. The move code loads lazily (its only await), then the registry checks the call again, and the commit runs in this order: prepare the log and holder, seed Pi's latest output, check that the call still runs, that no abort is in progress and that job admission is open, register the job, hand the command to it (the call's state becomes `moved`, its settle path the job's, the caller's abort detached), and only then tell the job registry's listeners and end the call. No listener sees the job before that transfer, and a listener that throws or aborts the caller changes neither the owner nor the job's settlement: each listener's failure is caught on its own, and a job's settlement always resolves its end and releases its log's holder (amended 2026-12-07 after review: a throwing listener had left a running entry behind a refused move, and a listener could abort the caller before its abort was detached). A failure before the commit leaves the call in the foreground, Escape still working. Moves close before the session's end snapshots its jobs.

A move names one call. A parent's letter moves the one eligible call when exactly one runs and it started before the letter's send time (both from this machine's clock), and moves nothing and lists the calls when several run; a letter the overlay writes carries the call it showed (a runtime-only target: the call id and the start the child's state file recorded, with an `origin` the overlay's runtime writes) and moves that call or nothing, never a later call that reuses the id. The overlay's sheet stays on that invocation through refreshes. A top-level call returns the moved text with no structured value (no exit status exists yet); a nested call fails with it as its error, so a script does not run its next step as if the command had finished. The note is also delivered as an ordinary parent letter at the next boundary, so a script that swallows the error cannot drop it; the operator's note with a move of the session's own call goes to that session's agent as the operator's steer, once and whole, as the overlay's `m` sends it. A move receipt is written once per letter and never replayed.

## What a moved job is, and is not

A moved job owns the command Pi's `bash` started. It has no process id, no crash record, no leftover scan and no log cap. Its log is Pi's latest output snapshot (the lines Pi keeps), replaced on each update, not the whole output; its exit message names Pi's full-output file when Pi saved one. It keeps the call's start time and Pi's timeout, and reads its end from Pi's real result: an exit code, Pi's timeout, or a failure while it ran. Escape, an `interrupt` and the end of the run no longer stop it. A normal end of its session, a kill of the subagent through pi-subagents and the timeout wrap-up that replaces the child's process end it. A crash or a SIGKILL of the Pi process runs no shutdown handler and no exit hook: the command Pi spawned in its own process group can keep running, and a moved job has no crash record, so nothing later finds or stops it. A `pi -p` child holds its run for it (the durable turn) and refuses a move when the durable turn is off. In a child without `exec_command` nobody can stop the job in this version; the move texts say so.

The job lifecycle (exit messages, the durable turn, stopping jobs at the session's end and on the exit signal, `/reload`) is installed at session start in every session whose `bash` pi-subagents owns, also in a subagent without `exec_command`; one owner per process (`childHelperOwnsSessionBash`). The child extension graph stays free of static typebox and pi-tui imports: the move code and the exit renderer load on the first move, and the renderer also at session start when the session already holds a job or an exit message.

## How this amends ADR 0008

ADR 0008 rejected an automatic yield and set conditions for a later design: yield only top-level calls, keep a pending-message state until the model read the message, yield only when every open call of the batch can, and keep Pi's own `bash` output. This design does not meet those conditions; it replaces them for a requested move: an explicitly targeted single call instead of every open call, nested calls included but failing with an error, a truthful result that says the call returned and which other calls still keep the turn open (never that the model went on), the note delivered as an ordinary letter, and Pi's own output kept. The automatic yield stays rejected.

## Consequences

- Every subagent that cannot launch subagents now runs pi-subagents' own `bash` wrapper, also without `exec_command`.
- `subagent_message` gains the kind `background`; the letter format gains the optional runtime-only fields `origin` and `target`, which a model's arguments cannot set. An older reader drops such a letter as unreadable.
- A moved job's command outlives the call. It does not outlive a session that ends normally, is killed through pi-subagents or is replaced by the timeout wrap-up; it can outlive a Pi process that crashes or is killed with SIGKILL, with no record of it.
