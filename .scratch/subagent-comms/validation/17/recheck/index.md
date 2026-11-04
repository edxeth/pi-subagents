# Issue 17 re-check: what killed the parent

The first diagnosis of issue 17 blamed the child-side auto-exit `agent_end` handler. This folder holds the re-check that
found the caller's terminal-summary reaper instead (`verdict.md`, `FINDINGS.md`; written in `/tmp/verify-this/`, so
paths there point to `/tmp`).

- `harness/`: the probe of the ticket's Reproduction plus an observer extension (`obs.js.txt`, the source of the
  `observer/obs.js` the runs loaded; renamed so the repository's lint skips it), loaded by the root
  (`-e`) and by the probe parent (its `extensions:` list). It logs Pi events, signals, child exits, and every
  `process.kill` / `ChildProcess.kill` with a stack; with `ISSUE17_SUPPRESS_REAPER=1` the root drops only the SIGTERM
  whose stack goes through `pollOnce` and not through a time-limit or abort kill (`run.sh`, `analyze.py`,
  `defs-obs/`, `defs-sibling/`).
- `observer-logs/`: one log per run. `base-*` (no suppression: base-1 and base-2 lost, base-3 errored and retried, no
  race), `treat-*` (reaper SIGTERM dropped: 3 of 3 answered), `sibling-*` (opt-out unset, launch plus `bash` in one
  batch: 3 of 3 lost), `default-*` (opt-out unset, launch alone: the durable hold, no race, 2 of 2 answered).
- Adversarial reviews of these findings: `~/.pi/artifacts/reviewer/issue17-astra-review-20261104-191607.md`
  (`openai/gpt-6-astra:xhigh`) and `~/.pi/artifacts/reviewer/issue17-fable-review-20261104-192446.md`
  (`anthropic/claude-fable-5-1:xhigh`). Both confirmed the reaper cause and refuted the first diagnosis; the fix follows
  Fable's design, Astra's broader completion-verdict change is ticket 18.
