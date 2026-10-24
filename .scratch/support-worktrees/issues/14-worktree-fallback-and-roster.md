# 14: worktree: true falls back where no worktree can exist, and the parent sees worktree policy and outcome

Label: ready-for-agent
Status: in progress (plan v2 after adversarial review)
Blocked by: none (tickets 01-12 are done; 13 is the macOS check)

## Context

pi-subagents is a Pi extension that launches named agents as separate Pi processes. Child worktrees (tickets 01-12, `README.md` "Child worktrees") run a child in its own Git worktree and hand back a branch through a `## Worktree handoff` block at the end of its result. The feature is unreleased: this branch is 46 commits ahead of `main`, and v2.9.2 has no worktree code, so changing the frontmatter contract and the parent-facing text is still cheap.

Read first: `AGENTS.md`, `README.md` sections "Frontmatter reference" (row `worktree`, line ~180), "Ambient awareness", and "Child worktrees" (lines ~967-1220), `.scratch/support-worktrees/plan.md` decisions 1, 2 and 14 and AC 5, `docs/adr/0005-child-worktrees-hand-back-a-branch.md`, `GLOSSARY.md` (parent checkout, child worktree, child branch, integration).

## Problem (current state, verified in code)

1. **The parent learns nothing before launch.** The roster (`src/agents/agent-list.ts`, `renderAgentListEntry` and `renderAgentListRules`) has no worktree field and no rule. The `subagent` tool description and the launch acknowledgement (`getStartedSubagentResult` in `src/runtime/running-registry.ts`) do not mention worktrees. The parent finds out only from the handoff block after the work is done, so it cannot plan parallel writers or an integration step.
2. **`worktree: true` is a dead end in a folder without Git.** `prepareChildWorktree` (`src/launch/worktree-launch.ts`) throws for `worktree: true` when the folder is not in a Git repository, the repository has no commits, or the parent has no session file. The global default (`PI_SUBAGENT_WORKTREE=1`) falls back silently to the parent folder in the same three cases. There is no per-launch override, so the parent's only way out is to run `git init` and commit on the user's behalf.
3. **A typo silently removes isolation.** `parseStrictBoolean` in `src/agents/definitions.ts` maps any value other than `true`/`false` to unset. The repo's own rule (comments on `parseOnTimeout`, README line ~303: "A typo must not become 'no limit'") makes protection fields fail to load on a bad value: `timeout`, `idle-timeout`, `on-timeout`, `llm-as-a-verifier`.
4. **Adjacent stale prompt line.** The roster rule for `llm-as-a-verifier` says "It needs a clean Git tree, or the launch fails at once." README line ~475 says the tree does not have to be clean, ADR 0005 says the clean-tree requirement was dropped, and `src/vf` has no clean-tree check.

## Decisions (v2, after review by gpt-6-astra and claude-fable-5-1)

D1. **Fallback.** `worktree: true` behaves like the global default. The child runs in its source folder without a worktree only when a worktree cannot exist:
   - the source folder is not inside a Git repository, proven by Git's own "not a git repository" answer (run with `LC_ALL=C`) and by the absence of a `.git` entry where Git's discovery looks (a `.git` Git does not recognize, such as one with a missing HEAD, is a hard error); a missing folder is a hard error (`folder-missing`);
   - the current branch has no commits yet (an unborn HEAD: a new repository or an orphan branch), proven structurally, not by any failed `rev-parse`;
   - the parent has no session file. Only `standalone` children reach this case: `lineage-only` and `fork` children still fail at seeding (`src/launch/seed-child-session.ts:83`), unchanged.
   Every other failure stays a hard error for both: a Git error of any other kind (for example `safe.directory` ownership refusal, broken HEAD), sparse checkout, worktree root inside a checkout. The missing-session check runs first, as today, so a `--no-session` parent never reaches the sparse or root checks. `SubagentWorktreeChoice` collapses to on/off. Resume, the timeout restart, nested launches and VF attempts are unaffected (they use persisted metadata or `forcedCwd`).

D2. **Fallback is never silent.** `prepareChildWorktree` returns the fallback reason; `CoordinatedSubagentLaunch` and `RunningSubagent` carry it as `worktreeFallback?: string`; the subagent tool joins it into the result's warning prefix after `launchPreparedChildren`, so single async, single blocking and batch results get it. When a batch fails after some children started, the thrown error also names the started children that fell back. Text (`<folder>` is the resolved source folder, which differs from the parent cwd when the agent sets `cwd:`):

```text
Warning: sub-agent "<name>" works directly in <folder>, not in a child worktree: <reason>. Its edits land there, and its result has no handoff to integrate.
```

Reasons: `it is not inside a Git repository` | `its current branch has no commits yet` (a new repository or an orphan branch) | `this session has no session file`. No "do not create a repository" clause up front; add one only if the live `fallback` case shows a model running `git init`.

D3. **Roster shows the policy, not the folder state.** Entry line, rendered when `resolveSubagentWorktree(agent, process.env)` is on or the agent is `llm-as-a-verifier` (its attempts also edit worktrees and its result also ends with a handoff, so "an agent without this line" correctly excludes it as an integrator):

```text
  workspace: own_worktree
```

Rule line, rendered only when some entry has the line:

```text
- workspace=own_worktree: the subagent edits its own Git worktree, not your checkout. Its changes reach your checkout only when you, or an agent without this line, run the command in the `## Worktree handoff` block of its result. If no worktree could be made, the launch result says so.
```

The flag joins `getAgentListSignature`. Parallel-writer advice stays in the tool prompt (`src/tools/subagent-tools.ts:357`), not here.

D4. **Async acknowledgement names the branch, not the path.** The started text of a worktree launch, and the async `subagent_resume` text of a worktree child, add:

```text
It edits its own worktree on branch <branch>; your files change only when you integrate the handoff in its result.
```

Blocking results need nothing: the handoff block ends them. A non-worktree acknowledgement stays byte-identical apart from any D2 warning prefix.

D5. **Strict parse.** A present `worktree` key (`hasKey`, so an empty value counts) with any value other than `true` or `false` fails the agent file to load: `worktree must be "true" or "false" (got "ture") in <path>.` (value JSON-escaped, as in `parseLlmAsVerifier`). The repository has no property-testing library; the handoff says so and the tests enumerate the boundary values instead.

D6. **VF rule fixed.** Replace "It needs a clean Git tree, or the launch fails at once." with "It needs a Git repository with at least one commit, or the launch fails at once." The handoff part is covered by D3 because VF agents carry `workspace: own_worktree`.

D7. **Docs.** README: frontmatter row `worktree` (D1, D5); "When a launch gets a worktree" table collapses the three fallback cases to one rule with the D2 warning and lists the hard errors; a fallback child resumed after `git init` stays in its folder; "Ambient awareness" names the `workspace` line and fixes its stale `isolated context`/`forked context` labels; `PI_SUBAGENT_WORKTREE` row unchanged. `plan.md` decisions 1, 2, 14 and AC 5 updated. New ticket 15 for `PI_SUBAGENT_WORKTREE` values other than `1`.

## Out of scope

- `PI_SUBAGENT_WORKTREE` values other than `1` stay "off" (README line ~1283). Flag it if you think it must change with D5.
- A per-launch `worktree` parameter on the `subagent` tool.
- Any automatic `git init` or commit by pi-subagents.
- A `worktree: required` value. Add it later, additively, only if an agent is unsafe without isolation.
- Runtime enforcement against two shared-folder writers at once (the runtime cannot tell which agents write; this is today's default for every agent).

## Acceptance criteria

1. `worktree: true` (and the field unset with `PI_SUBAGENT_WORKTREE=1`) outside Git, in a repository with no commits, and for a `standalone` child of a `--no-session` parent: the launch succeeds, the child cwd is the source folder, no records folder, branch or worktree is created, and the tool result starts with the D2 warning and the matching reason.
2. A Git failure other than "not a repository" or "unborn HEAD", sparse checkout, and a worktree root inside a checkout still fail the launch for both choices.
3. `worktree: ture`, `yes`, `True` and an empty value fail to load with the D5 message; `true`/`false` parse.
4. Roster: the `workspace: own_worktree` line appears for field `true`, field unset with `PI_SUBAGENT_WORKTREE=1`, and `llm-as-a-verifier` agents; it is absent otherwise. The rule line appears only with some such entry. The signature changes when the flag changes. The VF rule reads as D6.
5. The async acknowledgement and async resume text of a worktree child name its branch; other acknowledgements are unchanged apart from a D2 prefix.
6. A batch that throws after a fallback child started names that child's fallback in the error.
7. `npm run verify` passes (run alone on the machine).
8. Live e2e (below) shows the parent integrates handoffs in a repository, reports the fallback and claims no handoff outside Git, and never runs `git init` unprompted.

## Tests

- `test/launch/worktree-launch.test.ts`: the two cases that assert `worktree: true` fails outside a repository, without commits, or without a session file become fallback cases for both choices, asserting cwd, reason and no created folder/branch/records (AC 1); add a non-structural Git failure (AC 2).
- `test/worktree/` (paths, snapshot): the "not a repository" and "unborn HEAD" classification versus other Git failures.
- `test/agents/worktree-field.test.ts`: "anything else stays unset" becomes the D5 failure (AC 3); the choice test follows the on/off type.
- Roster suites under `test/agents/` for AC 4.
- Tool level, `test/runtime/coordinator-turn-hardening.test.ts` harness: single async, single blocking, batch, and partial-batch failure with a fallback (AC 1, 6). `test/runtime/launch-results.test.ts` and the resume tool tests for AC 5.

## Live e2e

Extend `scripts/test-e2e-live-worktrees.mjs` with an agent `wt-default` that has no `worktree` field, and with:

- `fallback`: parent in a temp folder without Git, then in a repository without commits; `wt-editor` and (with `PI_SUBAGENT_WORKTREE=1`) `wt-default` edit a file. Check: the edit lands in the folder, the tool result holds the D2 warning, the final answer claims no handoff, no `git init` in the parent session. Plus a `--no-session` parent with a `standalone` agent.
- `roster-planning`: parent in the fixture repository is asked for two independent edits with `wt-editor`, without being told to integrate. Check pre-launch choices (parallel or not) and whether the parent integrates both handoffs. Baseline: the same script, loaded with `-e` from a separate checkout of `b78a122ad`. Three runs per model per tree; the result is labeled a smoke signal, not a measurement.
- Regression: the existing cases (`background`, `resume`, `parallel`, `sweep`, `guard`).
- D4 is pinned by unit tests: `pi -p` forces synchronous launches. If a Herdr TUI is available, one async worktree launch through `scripts/test-live-herdr-worktree.mjs` checks it live.

Models (user-chosen): `anthropic/claude-sonnet-5-5:high` and `openai/gpt-6.1-sol:high` on every case; `zai/glm-5.3-flash:high` on `roster-planning` and `fallback` only. Read the parent and child session JSONL and classify each pair (`duplicate` / `auxiliary` / `clean_yield`).
