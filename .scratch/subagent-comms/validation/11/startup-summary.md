# Startup cost, base bc2804584 vs final tree (hyperfine, 20 runs, 3 warmups, median instructions)

Both trees were checked out side by side under /tmp (a worktree of the base commit, and a worktree of the base commit with this branch's `src/`, `skills/` and `package.json` copied in), with the same `node_modules`. Raw data: `startup.json`.

| command | median instructions | stddev |
| --- | --- | --- |
| pi -ne --offline --no-mcp --help | 2,369,840,429 | 5,284,982 |
| pi -ne --offline --no-mcp -e /tmp/t11-base/src/index.ts --help | 2,909,842,970 | 6,470,347 |
| pi -ne --offline --no-mcp -e /tmp/t11-final/src/index.ts --help | 2,911,535,358 | 8,645,723 |

Final minus base: +1.7M instructions (+0.06%), inside one standard deviation. The export writer (`src/session/transcript-export.ts`) loads on first use; the startup graph gains `src/tools/subagent-transcript-export.ts` and `src/runtime/transcript-export-lifetime.ts` (Node built-ins only). The child extension graph is unchanged: no new import reaches `src/tools/subagent-done.ts`.

Note: a first measurement compared the base worktree under /tmp with this worktree under ~/pi-subagents-comms and showed +43M; the same-location run above shows that delta came from the checkout location, not from the change.
