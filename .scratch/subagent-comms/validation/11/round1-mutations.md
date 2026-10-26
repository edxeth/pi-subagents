# Round 1: deliberate mutations (each reverted after the run)

Run with the PI_SUBAGENT_* variables unset.

1. `src/runtime/transcript-export-lifetime.ts`: size accounting over every kept file, temporary files included (`const finished = kept`).
   `node --test test/runtime/transcript-export-lifetime.test.ts`: 1 fail, "never evicts an export still being written to fit the size bound", `ENOENT: no such file or directory, rename '…jsonl.tmp-<pid>' -> '…jsonl'`.
2. `src/runtime/transcript-export-lifetime.ts`: the removed line `for (const dir of dirs) removeIfEmpty(dir);` put back at the end of `pruneTranscriptExports`.
   Same suite: 2 fail, "another observer's emptied folder stays …" and "leaves another observer's empty folder that an export is about to be written into" (`ENOENT … open '…jsonl.tmp-<pid>'`).
3. `src/session/transcript-export.ts`: `bytes > maxBytes` changed to `bytes >= maxBytes`.
   `node --test test/session/transcript-export.test.ts`: 1 fail, "writes an export up to the size limit and refuses a larger one without writing anything".
