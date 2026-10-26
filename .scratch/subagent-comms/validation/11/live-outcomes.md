# Ticket 11 live outcomes (2026-10-26)

Script: `scripts/test-e2e-live-transcript-export.mjs` (`npm run test:e2e-live-transcript-export`), run with the `PI_SUBAGENT_*` variables of the worker session unset and `PI_SUBAGENT_KEEP_E2E_TMP=1` so the session files could be read afterwards (the temp roots were deleted after reading). Raw outputs: `live-zai_glm-5.3_max.json`, `live-anthropic_claude-opus-5-5_high.json`; session excerpts: `live-session-excerpts.txt`.

Models: `zai/glm-5.3:max` and `anthropic/claude-opus-5-5:high` (two families), each with observation on and off (`PI_SUBAGENT_DISABLE_OBSERVATION=1`). All four cases passed (exit 0).

## What each case does and proves

1. Child: `pi -p` under `src/tools/subagent-done.ts` plus a fixture tool `inventory_lookup` that throws a 12,234-byte error (head line, 200 retry lines with a marker line in the middle, a final line). The child runs under `--append-system-prompt` with a canary. In all four runs the child called the tool once, got `isError: true`, replied `FAILED`, and exited 0. The state file existed with observation on and was absent with it off.
2. The harness adds an abandoned branch to the child session with Pi's `SessionManager` (branch to the first user entry, append a custom message with a canary, branch back to the old leaf, append a custom entry), then exports through `transcriptView`, the function the tool calls. Checked on every run:
   - no thinking: the glm child sessions held 2 thinking blocks each; the export counted `dropped.thinkingBlocks: 2` and holds no thinking text or block. The opus child sessions held no thinking blocks (count 0 = 0), so the thinking proof comes from the glm runs and the unit tests.
   - no system prompt material: the raw system message held the canary; the export does not, and counts `systemMessages: 1`.
   - active branch only: the off-branch canary is absent; `offBranchEntries: 1`.
   - capped result: `bytes: 12234`, 4,147 bytes shown (2 KiB head + marker + 2 KiB tail); head and final line kept, middle marker line cut.
   - the header names the child as `{ id, name, agent }` (the first glm run found the whole running record there; fixed and covered by a unit test before the reruns recorded here).
   - lifetime: a 25-hour-old export in another observer folder was removed by the next export; the cleanup handler the status tool registers kept the export on `reload` and removed it and its folder on `quit`.
3. Diagnosis parent: `pi -p` with `-e src/index.ts`, a named agent in the temp config (so the tools register), and `--skill <guide folder>`, prompted with the export path and the guide path. In all four runs the parent read the guide first, then ran `jq`/`head`/`tail` commands from the guide on the export (3 to 4 tool calls), and named `inventory_lookup` and quoted its last line `FINAL: connection refused by inventory.internal:8443`. Its system message listed 39 other skills and not the guide (`disable-model-invocation: true` keeps a loaded skill out). `subagent_status` was declared in the parent's tools with observation on and absent with it off.

Diagnoses:

- glm on: "Failing tool: `inventory_lookup` … Last error line: `FINAL: connection refused by inventory.internal:8443` …"
- glm off: "Failing tool: `inventory_lookup` … Last error line: `FINAL: connection refused by inventory.internal:8443` …"
- opus on: "The failing tool was `inventory_lookup`, called once with `{"sku":"SKU-4471"}` (export line 5 …). … The result was cut short in the export (12234 bytes in full), so I read its end. …"
- opus off: "The tool that failed is `inventory_lookup` … The export cut the middle of this 12,234-byte result, but it keeps the end, so that last line is complete. …"

Classification: clean_yield for the child (it did the delegated failing call and reported FAILED); the diagnosis parent is not a spawning parent here (it diagnoses from the export alone, as the scenario asks).

## Not run here

- `scripts/test-live-herdr-transcript-export.mjs` (`npm run test:live-herdr-transcript-export`): the TUI scenario where the parent model itself calls `subagent_status({ who, detail: "transcript" })` on a running interactive child and diagnoses the failure. It needs a headed parent (a `pi -p` parent waits synchronously for its children, so it cannot call the tool while a child runs). Written for the orchestrator to run in Herdr after the merge; its fixtures were checked offline (the generated extension loads and throws the expected 202-line error; the agent file is well formed).
