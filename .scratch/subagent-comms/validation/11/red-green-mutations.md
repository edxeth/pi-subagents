# Red-green evidence, ticket 11

## Red before green (each test written first, run, failed for the intended reason)

- test/session/transcript-export.test.ts: ERR_MODULE_NOT_FOUND for src/session/transcript-export.ts (module did not exist). After the first implementation two tests failed: the export's off-branch count included the session header line (a real bug, fixed in readActiveBranch), and the test's /thinking/ pattern matched the header key `thinkingBlocks` (test pattern narrowed to the block form `"thinking"` and `"role":"system"`).
- test/runtime/transcript-export-lifetime.test.ts: ERR_MODULE_NOT_FOUND for src/runtime/transcript-export-lifetime.ts. One expectation was corrected before green: the size bound removes the oldest files first, so the test now proves the age bound and the size bound in separate prune calls.
- test/tools/subagent-status-transcript.test.ts: 5 of 6 failed against the old tool with 'detail "transcript" is not available yet; use "status" or "steps".'; the guide frontmatter test passed because the guide file was written first.
- "the header names the child, not its whole running record": failed against the first glue version (the live run showed the running record in the header), passed after the fix.
- test/worktree/sweep.test.ts "leaves transcript export files alone": guards existing behavior (passes before and after; the sweep never touched export files).

## Deliberate mutations (each applied alone, focused suite run, reverted)

| Mutation | Killed by |
| --- | --- |
| headOf: drop the UTF-8 continuation-byte step | never splits a multi-byte character where it cuts |
| contentText: keep thinking blocks as text | keeps the conversation and drops thinking blocks and system material |
| compaction: do not count the system checkpoint | keeps the conversation and drops thinking blocks and system material |
| export ignores the operator's branch move | follows an operator's branch move that no new entry shows yet |
| prune: may remove the export just written | removes exports older than a day and the oldest beyond the size bound, never the new one |
| prune/remove: any file name counts as an export | touches nothing but export files, even a worktree root placed among them |
| shutdown cleanup also runs on reload | removes the session's exports when it ends, and keeps them across a reload |
| guide frontmatter without disable-model-invocation | ships the reading guide through the package's skills entry, and Pi keeps it out of system prompts |
| no-session child exported anyway | has nothing to export for a no-session child or before the first reply |

No property-testing library exists in the repository (design.md section 0 says so for ticket 07). The byte-cut code (UTF-8 boundaries) is covered by an exhaustive table instead: 2-, 3- and 4-byte characters at every alignment (0 to 3 pad bytes) against both cut points.
