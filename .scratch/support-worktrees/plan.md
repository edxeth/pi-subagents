# Plan: child worktrees for subagents

Status: v5 (final). It is v4 as confirmed by the maintainer on 2026-10-23, plus the fixes from the last review pass on v4 (Fable approved v4; Astra's one remaining item is folded in as prescribed). Branch: `feat/support-worktrees`.
Related: `docs/adr/0005-child-worktrees-hand-back-a-branch.md`, `GLOSSARY.md` (parent checkout, child worktree, launch snapshot, child branch, rescue branch, integration).
Research: `/tmp/wt-research/pi-worktree-research-report.md` (Pi ecosystem) and `~/.pi/artifacts/researcher/harness-worktree-isolation-survey-20261023-131423.md` (other harnesses).
Reviews: v1 by Astra `~/.pi/artifacts/reviewer/child-worktrees-plan-20261023-135754.md` and Fable `~/.pi/artifacts/reviewer/pi-subagents-child-worktrees-plan-review-20261023-140823.md`; v2 closure by Astra `~/.pi/artifacts/reviewer/child-worktrees-plan-v2-20261023-142656.md` and Fable `~/.pi/artifacts/reviewer/pi-subagents-child-worktrees-plan-v2-closure-20261023-143029.md`; v3 closure by Astra `~/.pi/artifacts/reviewer/child-worktrees-plan-v3-20261023-143934.md` and Fable `~/.pi/artifacts/reviewer/pi-subagents-child-worktrees-plan-v3-closure-20261023-144122.md`; v4 pass by Astra `~/.pi/artifacts/reviewer/child-worktrees-plan-v4-20261023-145456.md` and Fable `~/.pi/artifacts/reviewer/pi-subagents-child-worktrees-plan-v4-pass-20261023-145458.md`. Section 11 maps findings to decisions.

## 1. Goal

Users choose, per agent definition or for all agents, whether child sessions run in their own Git worktree, so children that write files do not collide in the parent checkout. A worktree child hands back a branch; the parent integrates it, itself or through another subagent. LLM-as-a-Verifier (VF) uses the same mechanism. The design must not depend on how the parent checkout was created (Herdr, worktrunk, plain `git worktree`, a normal clone) and must behave the same on Linux and macOS.

## 2. Current state (facts)

- Children run in the parent's cwd unless `cwd` is set (`src/launch/child-launch-plan.ts:253`); an agent's `cwd` resolves against a definition-specific base (`src/launch/runtime-paths.ts:47-52`, `src/agents/definitions.ts:407-417`).
- Internal launch overrides `forcedCwd` and `launchEnv` (`src/types.ts:41-58`, `src/launch/launch-overrides.ts`) force the child process cwd and add env; the model-callable tool strips them. Definitions, capabilities, skills, and session paths still resolve against the source cwd. The seeded session header records the forced cwd (`src/launch/seed-child-session.ts`, `resolveSeedCwd`).
- Launch metadata stores `cwd: targetCwdForSession`, the source cwd (`src/launch/launch-metadata.ts:83`). It is read as the child process cwd by `getResumeCwd` (`src/launch/resume.ts:45-46`; callers `src/runtime/resume-delivery.ts`, `src/runtime/timeout-wrap-up.ts:206`) and as the definition cwd by `resolveResumeTargetCwd` (`src/runtime/resume-service.ts:184-194`). Resume and the timeout restart rebuild env from metadata (`src/runtime/resume-env.ts`, `buildWrapUpEnv`); they do not replay `launchEnv`.
- `resolveSubagentConfigDir` can make `<cwd>/.pi/agent` a child's `PI_CODING_AGENT_DIR` (`src/launch/runtime-paths.ts:15-19`, `src/launch/prep.ts:405-410`).
- Artifacts: `PI_ARTIFACT_PROJECT_ROOT`, which children inherit (`src/launch/prep.ts:483`), sets only the storage root (`src/artifact-storage.ts:28-31`). The project name is the basename of the first ancestor of the cwd that has a `.git` entry (`:5-25`); for a child worktree that is the worktree folder.
- Every child loads `src/tools/subagent-done.ts`; its `session_shutdown` handler writes the exit sidecar (`:270-285`). Pi's `reload()` emits `session_shutdown` (reason `reload`) and then `session_start` in the same process (Pi `dist/core/agent-session.js`, `reload`), so a shutdown event does not prove that a process exited. Stops are not always confirmed: cancellation sends SIGTERM without waiting (`src/runtime/running-registry.ts:126-148`), pane-close failures are swallowed (`src/runtime/interactive-watch.ts:279-285`), and an unconfirmed abort has its own result (`src/runtime/background-exit-summary.ts:199-214`). Portable process-group inspection lives in `src/runtime/process-group-liveness.ts`.
- Pi's `tool_call` event can block a call; codemode's nested calls go through `ctx.executeTool()` and the same handlers, which receive the full arguments (Pi `docs/extensions.md:261`, `dist/extensions/codemode/execute.js:468`, `dist/core/agent-session.js:328-338`). Pi opens a resumed session with its header cwd and stops when that folder is missing (`dist/main.js:556-568`). Pi auto-loads only `<agent dir>/extensions/*` (`dist/core/package-manager.js:381-403`). Context files come from the agent directory and every ancestor of cwd, de-duplicated by path (`dist/core/resource-loader.js:165-195`).
- `parent-close-policy: terminate` (default) stops children when the parent exits; `continue` leaves them running and stops delivery (`src/runtime/shutdown.ts:72-82`). Orchestrator mode leaves the parent only the subagent tools; the maintainer expects an orchestrator to delegate integration to another subagent.
- VF today: `src/vf/worktrees.ts` (clean-tree preflight; sibling worktrees on branches `vf/<run>/w<i>`; snapshot commit with a fixed identity, hooks and signing off; a recursive-delete fallback, `:296-301`), `src/vf/apply.ts` (winner staged by compare-and-swap), `src/vf/supervisor/verified-main.ts` (detached supervisor; base-drift check `:192-209`; a retryable verifier failure exits the supervisor `:479-491`; apply `:501-513`; removes every attempt folder after selection `:516-520`), `verified-settle.ts` (snapshots only completed attempts, `:58-78`), `src/vf/run/client.ts` (a dead supervisor is replaced with the current code, `:90-120`; verification retry needs every attempt folder, `:194-203`), `src/vf/run/types.ts` (manifest v3 and legacy v2, `:28-30`, `:330-350`), `src/vf/run/launch-delivery.ts:168-170` (reads `result.apply`). Attempt sessions are not resumable (`src/runtime/resume-service.ts:78-92`).

## 3. Lessons from the research

- No surveyed tool integrates subagent work automatically; integration commands exist (Cursor apply, container-use apply and merge, worktrunk merge), but a user or agent triggers them. Tools that integrated into a checkout with uncommitted changes lost work or confused users (Codex #38541, Cursor apply threads).
- Most tools start from committed HEAD; Claude Code users filed bugs when children did not see the parent's work (#27134, #75045). nicobailon refuses a dirty parent.
- Children escaped into the parent checkout when their prompt, forked transcript, or session header named parent paths (tintinweb #187, #250; nicobailon #907, #953, #2316; Claude Code #52958).
- Work was lost when a tool deleted a worktree whose capture failed (tintinweb #246, gotgenes #704) or recycled live worktrees (Claude Code #77268).
- `.worktreeinclude` is read by Claude Code, Codex, Conductor, worktrunk. A symlinked `node_modules` folder leaked into diffs (Cline Kanban).
- GPT models fill every optional tool parameter (tintinweb #231, #184). Temp-folder worktrees broke direnv and macOS path checks (nicobailon #185, gotgenes #714). Blocking Git calls froze a TUI (nicobailon #1902).

## 4. Verified Git and OS behavior (git 2.56.0 on Linux, throwaway repositories; planner and reviewers)

- Snapshot through a private index (copy of the file named by `git rev-parse --git-path index`; `.git/index` does not exist in a linked worktree), `git add -A`, `write-tree`, `commit-tree -p HEAD`: the real index is untouched; untracked files are included; ignored files are not. `commit-tree` fails without a configured identity and on an unborn HEAD.
- A tracked file flagged `assume-unchanged` or `skip-worktree` can hold edits that neither `git status` nor `git add -A` sees, in the parent and in a child worktree; `git worktree remove` without `--force` then deletes them. With sparse checkout, clearing the flag in a private index is not enough unless `git add` gets `--sparse`.
- In a child worktree, an untracked nested repository is not saved by `git add -A`, and files written inside a folder that the snapshot carries as a gitlink are invisible to `git status`; `git worktree remove`, with or without `--force`, deletes them. A dirty initialized submodule leaves the top-level tree unchanged.
- In a parent checkout with uncommitted changes in a file the child changed, `git merge` and `git cherry-pick` refuse.
- Plain `git apply` run from a subdirectory applies only paths under it and exits 0; `diff.relative`, `apply.whitespace=fix|error`, `diff.context=0`, `diff.submodule=diff`, and `apply.ignoreWhitespace` change or break the result. The anchored command in decision 4 applied all files from a subdirectory and neutralized these settings; `--no-ext-diff` and the prefix flags neutralize `GIT_EXTERNAL_DIFF`, `diff.noprefix`, and `diff.mnemonicPrefix`. Renames, mode changes, symlinks, binary changes, and CRLF apply correctly.
- At the checkout root, `git apply` applies nothing when a hunk conflicts, an added path already exists, or a deleted file is gone. It is not transactional for write errors: with an unwritable directory, an earlier file was applied before the failure.
- `git worktree lock` is a file in the worktree's Git admin folder; it survives crashes and blocks `remove`, `remove --force`, and `prune`; a missing worktree that is locked cannot be pruned until it is unlocked. `git worktree add --lock --reason <text>` creates a worktree that is locked from the start. `git worktree remove` without `--force` removes a worktree that holds only ignored files. Git creates the admin folder during `worktree add` and deletes it on removal; a folder placed there in advance makes Git pick another admin folder name. After a private-index capture, the child's real index still points at the old commit until `git read-tree <capture>` runs.
- A capture commit made while the child had switched to an existing user branch advanced that branch.
- `git ls-files -o -i --directory` collapses folders, so intersecting two such listings by string misses listed files inside an ignored folder; per-file listings intersect correctly.
- `node_modules/.bin/*` entries are relative symlinks in a real npm install. `ps -o lstart=` prints local time and, on macOS, follows the locale. `process.kill(pid, 0)` throws `ESRCH` for a missing process.

## 5. Decisions

(M) the maintainer decided it in a grilling or review round; (D) a planner default the maintainer accepted; "refined" marks a change made after review.

1. **Opt-in (M).** Frontmatter `worktree: true|false` per agent; `PI_SUBAGENT_WORKTREE=1` makes agents without the field use worktrees. No per-call tool parameter. A session launched before this feature has no worktree record and resumes as before, even when the global default is on.
2. **Launch snapshot (M, refined).** Git's record of the parent checkout when the child worktree is created: HEAD plus every tracked, staged, unstaged, and untracked non-ignored file, read through a private copy of the index.
   - Entries flagged `assume-unchanged` or `skip-worktree` are read from disk when the file exists and recorded as deleted when it does not; the flags are cleared in the private copy only.
   - Sparse checkout is not supported in this version: a parent checkout with sparse checkout enabled fails the launch with an error that says so.
   - The snapshot commit uses the fixed identity with signing off; its parent is HEAD.
   - A repository without commits (an unborn HEAD): the child runs in the parent's folder, as outside a repository, and the tool result warns (ticket 14). A HEAD that names a missing commit fails the launch.
   - Documented limits: untracked nested repositories arrive as empty folders, which the child note lists, and nothing written in them is ever saved; clean/smudge filters can change bytes; the snapshot is not atomic while the parent writes.
   - It never changes the parent's index or files.
3. **Hand back a branch (M).** pi-subagents never writes a child's changes into the parent checkout. The child works on its child branch, and the branch is handed back.
4. **Handoff text (D, refined).** After the child's report, a block with the child branch, the launch snapshot commit, the capture commit, a diffstat, and the command `git -C '<root>' diff --no-ext-diff --no-textconv --no-color --no-relative --submodule=short -U3 --src-prefix=a/ --dst-prefix=b/ --binary <from> <to> | git -C '<root>' apply --whitespace=nowarn --no-ignore-whitespace`, where `<root>` is the recorded top-level folder of the parent checkout, shell-quoted.
   - First run: `<from>` is the launch snapshot and `<to>` the capture commit.
   - Resumed run: the whole range from the launch snapshot, plus the run's own range from the previous capture commit. The run's own range is reported whenever it is non-empty, also when the whole range is empty (a run that reverted earlier work).
   - Rescue capture (decision 9): no apply command; the block names the rescue branch and the kept folder and says the child left its branch. The next run's own range starts at the last capture on the child branch, not at the rescue commit.
   - Notes: the command applies nothing when a hunk conflicts or an added path exists; after any failure, check `git status` before retrying; keep the branch until integration is verified; `git branch -D <branch>` after integration also ends the ability to resume the child; the branch contains the parent's uncommitted files from launch, so do not push it.
   - "No changes" means the run's own range is empty. The branch is deleted only when no handoff with changes was ever delivered for the child.
5. **Location (M, refined).** The root is `PI_SUBAGENT_WORKTREE_DIR` or else `<agent dir>/worktrees` of the top-level session (`PI_CODING_AGENT_DIR` or `~/.pi/agent`). The top-level session resolves the root once and passes it to its children through internal env, so nested children use the same root and a project `.pi/agent` folder cannot move it. Folder: `<root>/<repo>-<hash>/<child id>`. A root inside any checkout of the repository (from `git worktree list --porcelain`) fails the launch with an error that suggests `PI_SUBAGENT_WORKTREE_DIR`. The path is stored in the worktree record.
6. **Ownership records and claim (refined).** They live in a per-child folder `<git common dir>/pi-subagents/<child id>/` (from `git rev-parse --git-common-dir`). That folder exists before the worktree is created and after it is removed, every checkout of the repository finds it, and it is never captured.
   - `record.json`, written only by the owning session (temporary file, then rename): child session id, branch, snapshot commit, last capture commit on the child branch, parent checkout root, relative cwd, worktree path, the owner (a parent session, or a VF run and its run folder), and the lifecycle state (`launching`, `running`, `restarting`, `stopping`, `stopped`, `captured`).
   - `child.json`, written only by the child in `session_start`: its PID and process group, overwriting earlier values. The child never writes lifecycle state, because Pi also emits `session_shutdown` and `session_start` on reload inside a running process.
   - `claim/`, one exclusive claim holding `owner.json` (the claimant's PID, process group, session id, and a random nonce). It is created complete: the claimant writes a temporary folder with `owner.json` and renames it to `claim`, which fails when a claim exists, so no claim is ever seen without an owner. It is taken before `git worktree add` and held through creation, the whole run (including the gap of a report-only restart), capture, removal, unlock and prune, and recreation. Launch, resume, the timeout restart, capture, removal, and the sweep act only while they hold it. A parent `/reload` keeps it, because the process stays; the holder releases it when the work ends.
   - Takeover happens only while holding a second exclusive folder, `takeover/`, created with `mkdir` and held for milliseconds (it records PID and process group). Under it, the taker re-reads `claim/owner.json`, continues only when that owner is proven gone (decision 7), renames `claim` to `stale.<nonce>`, creates its own claim as above, deletes the stale folder, and removes `takeover/`. A claim whose owner is alive, unconfirmed, or unreadable is left alone.
   - A `takeover/` folder that already exists is never removed automatically: the sweep skips the child, and resume fails with an error that names the folder and says to delete it only when no Pi session uses the repository. The same message covers a claim with a missing or unreadable `owner.json`.
   - The output of `git rev-parse --git-common-dir` is resolved against the folder Git ran in, so every path above is absolute.
   - A worktree sidecar next to the child's session file (the pattern of `src/session/*-sidecar.ts`), written by the owning session after each capture, holds the last capture commit on the child branch and whether a handoff with changes was ever delivered. Resume reads it, and it outlives the records folder.
   - Worktrees are created with `git worktree add --lock --reason pi-subagents` under the claim, and `record.json` is written before the child starts.
   - The sweep deletes a child's records folder once its worktree is removed and its child branch no longer exists.
7. **Proof of stop (refined).** A child counts as stopped only when `process.kill(pid, 0)` reports `ESRCH` for its recorded PID and the process-group listing (`src/runtime/process-group-liveness.ts`) shows no member of its recorded process group. Everything else is not proof: a live or permission-denied PID, a failed listing, or a record without an identity. A reused PID can only keep a folder longer; it can never remove one early. Start times are not compared, because their printed form depends on time zone, locale, and clock changes. The same rule decides whether a claim holder is gone.
8. **Fully saved (refined).** After capture, all of these hold, or the folder stays:
   - a fresh snapshot of the worktree, taken by the decision 2 rules, has the same tree as the capture commit;
   - `git status --porcelain --untracked-files=all --ignore-submodules=none` shows no untracked or modified entries;
   - no `.git` file or folder exists below the worktree's top level, and every gitlink path in the capture tree has an empty or missing folder;
   - sparse checkout is not enabled in the worktree.
   Ignored files are disposable, including `.worktreeinclude` copies; the README says so.
9. **Capture and removal (M, refined).** Only under the claim and only for a child proven stopped.
   - If HEAD is the child branch: build the capture through a private index by the decision 2 rules, commit it with the fixed identity, `core.hooksPath=/dev/null`, and `commit.gpgsign=false`, and move the child branch only from the expected old commit. Then `git read-tree <capture>` sets the stopped child's real index to the capture tree without touching its files, so status and removal see a clean worktree.
   - If HEAD is detached or on another branch: store the capture at an owned rescue branch `pi-subagents/<agent>/<child id>-rescue-<n>`, move no other ref, and keep the folder.
   - Then check decision 8. If it holds: `git worktree unlock`, then `git worktree remove` without `--force`. If Git refuses, the folder stays. Nothing is ever deleted recursively.
   - An unproven stop (unconfirmed kill, failed pane close, process group still alive, exhausted shutdown budget) keeps the folder, and the outcome says so.
10. **Resume (M, refined).** `subagent_resume` takes the claim and reads the record.
    - Folder present, record matching, child proven stopped: reuse it.
    - Folder present but HEAD is not the child branch, or the child is alive or unconfirmed: fail with an error that names the folder.
    - Folder missing: if Git lists a missing locked worktree at that path, unlock that registration and prune it; then `git worktree add --lock` from the child branch at the stored path, and copy `.worktreeinclude` files again from the parent's current files.
    - Branch deleted: a clear error, except for a child that never handed back changes and whose branch was deleted as "no changes"; that child gets a new launch snapshot. The worktree sidecar (decision 6) tells the two cases apart, also after the sweep deleted the records folder. A run that changed nothing after an earlier changed handoff resumes on the existing branch. Branch checked out elsewhere: fail without force.
    - Process cwd and session-header cwd are the worktree path plus the relative cwd; definitions still resolve from the source cwd; the guard env is rebuilt from the record on resume and on the timeout restart. A malformed record fails closed.
11. **Leftover sweep (M, refined).** Runs after `session_start` in top-level sessions only, loads its module with a dynamic `import()`, and returns at once when `<git common dir>/pi-subagents/` does not exist. For each child folder there: take the claim, or skip the child when the holder is alive or unconfirmed; for a VF attempt, follow decision 16; otherwise, when the child is proven stopped, capture, check decision 8, remove, and name the saved branch in a one-line notice; anything that cannot be proven stays and is listed with the reason. Worktrees without records are never touched.
12. **Ignored files (M, refined).** `.worktreeinclude` at the repository root, in gitignore syntax.
    - Files to copy: the per-file intersection of `git ls-files -z -o -i --exclude-from=.worktreeinclude` and `git ls-files -z -o -i --exclude-standard`, without `--directory`. The copier may copy a whole folder when every file in it qualifies.
    - Regular files: `fs.copyFile(src, dst, fs.constants.COPYFILE_FICLONE)`, which clones on APFS, Btrfs, and XFS and copies elsewhere; file modes are kept. Unreadable sources fail the launch with an error that names them.
    - Symlinks are copied as symlinks with the same target text, so relative links such as `node_modules/.bin/*` and workspace links keep working. After all copies are made, each copied link is resolved from its new place in the worktree, lexically and through link chains, and the launch fails, naming the link, when the result lies inside a protected root of decision 13. This covers relative and absolute spellings and dangling links.
    - After copying, the worktree must show no untracked entries; otherwise the launch fails and names the path. This catches a copied link that Git would capture.
    - pi-subagents never replaces a file or folder with a link to the parent checkout.
13. **Child note and guard (M, refined).** The prompt note names the worktree and the parent checkout root, tells the child to work only in the worktree and to translate parent paths from its task or transcript, lists the folders whose content is never saved (empty nested-repository folders), and says the branch is set on purpose: do not create, switch, or push branches. The guard is a `tool_call` handler in the child. Protected roots: every checkout of the repository from `git worktree list --porcelain` (given path, real path, and `~/` form) plus the worktree root, minus the child's own worktree. Rules per tool:
    - built-in file tools (`read`, `write`, `edit`, `ls`, `grep`, `find`): only their path arguments;
    - `bash`: the command text;
    - `codemode`: not the script text; each tool call the script makes passes the same handler and its own rule;
    - pi-subagents' own tools: exempt;
    - any other tool (extensions, MCP): every input string.
    Matches stop at path boundaries. The block message names the path and its equivalent in the child's worktree. The guard is a guardrail, not a sandbox: paths built at runtime and programs that write on their own get through, and Git hooks and filters run outside it.
14. **Outside a Git repository (D, revised by ticket 14).** `worktree: true` and the global default both run the child in its folder, and the tool result warns with the folder and the reason. The same holds without a parent session file. Only Git's own "not a git repository" answer counts; any other Git failure fails the launch.
15. **Working folder (D, refined).** The worktree belongs to the repository that contains the child's effective source cwd (after the agent's `cwd` is resolved). The child's cwd is `<worktree>/<relative path>`. Snapshot, guard, and handoff use that repository's top-level folder.
16. **VF parity (M, refined).**
    - The parent takes the single launch snapshot before starting the supervisor; all attempts start from it, and the base-drift check goes away.
    - Every attempt that stopped is captured, including failed and cancelled ones; only completed attempts are verifier candidates.
    - The ownership record of an attempt names its run. Attempt folders stay while the run record is not final, whatever the supervisor's process state: a dead supervisor is not final, and its run can still be replaced and retried. Final means the winner was handed back, the user cancelled the run (`subagent_kill` or the overlay), or the run record marks the failure as not retryable. Then the winner's branch is handed back with the decision 4 block, and runner-up branches stay.
    - `src/worktree/` has no Pi imports, because the supervisor imports it.
    - A run created by the previous version (manifest v2 or v3) finishes under its old rules while its old supervisor runs, because that process keeps its old code. The new code renders its staged outcome as before and refuses both a replacement supervisor and a verification retry for such a run, because either would start the new supervisor code. The error names the run, its version, and the folders and branches to clean by hand.
    - Attempt sessions stay non-resumable. The `worktree` field changes nothing for VF agents.
17. **Nested children (D).** A child that may spawn gives its own worktree children a launch snapshot of its worktree; they hand back to it and use the inherited root.
18. **Names (D).** Child branches `pi-subagents/<agent>/<child id>`, rescue branches `...-rescue-<n>`, VF attempt branches `pi-subagents/vf/<run>/w<i>`; `<child id>` is a short form of the child session id. README and handoff warn that these branches can hold uncommitted parent files.
19. **Submodules (D).** Not initialized in child worktrees. Content in a submodule or gitlink folder keeps the folder (decision 8).
20. **Artifacts (D, new).** The top-level session passes its repository's root through internal env, every worktree child in a nested chain inherits it, and artifact project naming (`src/artifact-storage.ts`) uses it, so artifacts are filed under the repository's name, not a worktree folder's. This is separate from the immediate parent checkout root that snapshot, guard, and handoff use.

## 6. Defaults chosen without a separate question

- `git worktree add` runs with the user's Git configuration, so post-checkout hooks and LFS filters run in each new worktree; the README says they run outside Pi's guard and project trust.
- All Git calls in the parent process are asynchronous.
- Every launch takes its own launch snapshot (VF: one per run).
- The sweep covers the repository of the session's cwd.
- Sparse checkout is unsupported in this version (decision 2).
- Context files differ in a child worktree: ancestors between the home folder and the repository are not loaded, ancestors of the root are. The README documents this.

## 7. Implementation outline

New ownership folder `src/worktree/` (no Pi imports; `src/vf/worktrees.ts` moves here):
- `git.ts`: asynchronous Git runner with a fixed safe configuration, including the status and diff options above.
- `paths.ts`: root, repository key, names, protected roots.
- `snapshot.ts`: the decision 2 routine, used at launch, at capture, and for the decision 8 check.
- `record.ts`: records and claim in `<git common dir>/pi-subagents/<child id>/`.
- `liveness.ts`: the decision 7 rule, built on `src/runtime/process-group-liveness.ts` (move it here if it must stay free of Pi imports).
- `create.ts`: `worktree add --lock`, record, include copies.
- `include.ts`: `.worktreeinclude` matching and copying.
- `capture.ts`: capture, rescue, decision 8 check, removal.
- `handoff.ts`: the handoff block.
- `sweep.ts`: leftover sweep (dynamic import).
- `guard.ts`: protected-root matcher and per-tool rules.

Wiring:
- `src/agents/definitions.ts`: the `worktree` field and `PI_SUBAGENT_WORKTREE`.
- `src/launch/`: resolve the effective source cwd, its repository, and the worktree; take the claim; set process cwd and session header through the `forcedCwd` path; pass guard, root, and artifact env; persist a `worktree` record in launch metadata.
- Readers: `getResumeCwd` callers switch to the worktree path; `resolveResumeTargetCwd` keeps the source cwd; `src/runtime/resume-env.ts` and `buildWrapUpEnv` rebuild the worktree env.
- `src/runtime/`: capture after proof of stop and before routing; an unproven stop keeps the folder and the outcome says so; the timeout restart keeps the claim.
- Child side (`src/tools/`, loaded by `subagent-done.ts`): prompt note, guard, process identity in `session_start`.
- `src/artifact-storage.ts`: project naming from the recorded top-level repository root when the worktree env is present.
- `src/session/`: the worktree sidecar (decision 6).
- `src/subagents.ts`: schedule the sweep after `session_start` in top-level sessions.
- `src/vf/`: decision 16; remove `apply.ts`, the clean-tree preflight, and the recursive-delete fallback; keep legacy readers.
- Docs: README (frontmatter table, environment variables, a "Child worktrees" section, the VF section), GLOSSARY.md, ADR 0005.
- Every `src/` file stays under 600 lines; tests live under `test/worktree/` and are registered in `test/test.ts`.

## 8. Acceptance criteria

1. A worktree child launched from a parent with staged, unstaged, and untracked changes, and with flagged files both edited and deleted on disk, starts with exactly the decision 2 content; the parent's index and files are unchanged; a parent with sparse checkout fails the launch.
2. Ignored files listed in `.worktreeinclude` arrive as copies with their modes, including a listed file inside an ignored folder and a listed sub-folder of an ignored folder; relative symlinks in `node_modules/.bin` are copied as links and still run; a relative, absolute, or dangling link that resolves into a protected root fails the launch; no copied entry shows as untracked.
3. The generated handoff command, run from a subdirectory of the parent checkout with `diff.relative=true`, `diff.context=0`, `diff.submodule=diff`, `apply.whitespace=fix`, and `apply.ignoreWhitespace=change` set, and with spaces and quotes in the root path, makes the touched paths byte-equal to the capture tree on top of parent changes outside the patch context.
4. A child whose first run changed nothing reports "no changes" and leaves neither folder nor branch. A resumed run that reverts work already handed back reports its own range and keeps the branch.
5. With `PI_SUBAGENT_WORKTREE=1`, agents without the field run in worktrees and `worktree: false` opts out; outside a Git repository and in a repository without commits, both run in the folder and the tool result warns (ticket 14); an older session without a worktree record resumes as before.
6. Guard: a `write` inside the worktree whose content quotes a parent path is allowed; a `write` or codemode-nested `edit` into the parent checkout is blocked; a `bash` command naming the main checkout of a linked parent is blocked; an MCP tool input with a parent path is blocked; pi-subagents' tools are never blocked; the message names the worktree path.
7. Resume reuses a matching folder, recreates a missing one (also a missing locked registration) from the child branch at the stored path, and fails clearly for a mismatched folder, a live or unconfirmed child, a deleted branch, and a branch checked out elsewhere; the timeout restart runs in the worktree with the guard. A child whose runs never changed anything resumes from a new launch snapshot even after the sweep deleted its records folder; a child whose changed branch the integrator deleted fails clearly.
8. A normal stop with edited tracked, flagged, and untracked files captures them all and removes the folder. The folder stays and is reported for: files in a gitlink folder, a nested repository, a dirty submodule, sparse checkout enabled in the child, an unconfirmed stop, a surviving process in the child's group, a failed pane close, a capture or removal failure, and a child that switched to a user branch (that branch is unchanged and a rescue branch exists).
9. Claims and sweep: two sessions sweeping one repository, a sweep during provisioning, a resume racing a sweep, two contenders that both judged one claim stale (exactly one takes over, and the other never replaces the new claim), a leftover `takeover/` folder (never removed automatically; the error names it), the report-only restart gap, recreation of a missing locked worktree, and a reload inside a live child or parent all leave work intact; a claim is taken over only when its holder is proven gone, never when it lacks a PID and process group; a dead child is captured and removed; worktrees without records are untouched.
10. VF: mixed successful and failed attempts, all attempts failed, cancellation, a supervisor that exited after a retryable verifier failure (folders kept; replacement and retry work), a sweep while the run is not final, a legacy run whose old supervisor still runs, and a legacy run whose supervisor died (replacement and retry refused with an error that names what to clean) all behave as decision 16 says.
11. The artifacts of a worktree child and of its own worktree child are filed under the top-level repository's project name.
12. Linux and macOS behave the same.
13. `npm run verify` passes.

## 9. Verification plan

- Tests with real `git` in temporary repositories for every criterion above; process cases (reload, surviving group members, claims held by dead or live processes) use deterministic fixture processes, never a model asked to sleep.
- The handoff test executes the exact generated command text.
- VF tests updated: `test/vf/worktrees.test.ts`, `apply-gate.test.ts` replaced, supervisor, replacement, retry, and run-result tests, legacy fixtures.
- Live repros per AGENTS.md with two model families named by the maintainer: background child (`pi -p`), interactive child in Herdr (TUI), parallel children, resume, leftover sweep after killing the parent, VF end to end.
- macOS needs a real run (APFS cloning, case-insensitive paths, `/private/var`, BSD `ps`); the maintainer's machine is Linux, so this stays open until a macOS run happens.

## 10. Open risks

- `core.fsmonitor` and `core.splitIndex` with a copied index were not exercised.
- A file the parent writes during the snapshot can be read mid-write (documented, not solved).
- Large untracked files that are not ignored are written into the object store at every launch.
- A long-lived process that reuses a recorded PID keeps a folder until it exits.
- User post-checkout hooks and LFS filters cost time in every new worktree.
- The minimum Git version for `worktree add --lock --reason` must be confirmed and stated in the README.

## 11. Review record

v1 to v2:
- Handoff partial apply and user settings (Fable P0/P1, Astra F4): decision 4. Write errors (Astra F10): decision 4 notes.
- Sweep liveness and the persistent lock (both P1): decisions 6, 7, 11. Outcome is not proof of stop (Astra F3, Fable P2): decisions 7, 9.
- Nested repository deleted (Astra F1): decisions 8, 19. Capture moved a user branch (both): decision 9.
- Index path, flagged entries, identity, unborn HEAD (both): decision 2. Resume and restart cwd and env (both): decision 10, section 7.
- Agent `cwd` and subdirectories (Astra F7, Fable P2): decision 15. Root inside the checkout (Fable P2): decision 5. Marker location, sweep concurrency, startup cost (Fable): decisions 6, 11.
- Guard false positives (both): decision 13. VF failed attempts, retry, upgrade (Astra F8/F9, Fable P2): decision 16. Filters and concurrent edits (Astra F11): decision 2. Branch exposure (Fable P2): maintainer kept branches with warnings.

v2 to v3:
- Flagged files lost at capture (Astra C1, P0): decisions 8 and 9 use the decision 2 routine for capture and compare a fresh snapshot.
- `session_shutdown` is not proof of exit (Astra C2); start times depend on time zone and locale (Fable P1): decisions 6 and 7 (identity only from the child; proof by `ESRCH` and an empty process group; start times not compared).
- Shared exclusion for resume, restart, capture, sweep (Astra C3); stale sweep lock (Fable P3); late child writes during a restart (Fable P2): decision 6 claim.
- VF retention after the supervisor exits (Astra C4, Fable P2); legacy runs and replacement supervisors (Fable P2): decision 16.
- Sparse checkout (Astra C5): decision 2 rejects it.
- Directory-collapsed matching (Astra C6, Fable P2): decision 12.
- Resumed run that reverts work (Astra C7): decision 4.
- Missing locked worktree (Astra C8): decision 10.
- Gitlink folders hide new files (Fable P1): decisions 2, 8, 13.
- Symlinks in `.worktreeinclude` copies (Fable P1): decision 12 copies links as links. Fable suggested copying link targets instead; that was declined because npm `.bin` scripts load files relative to their real location and break as copies.
- `--no-ignore-whitespace`, rescue handoff, status flags, resume mismatch, unborn HEAD under the global default (Fable P3): decisions 4, 8, 10, 2.
- Wording (Astra C9, Fable P3): ADR and glossary updated; glossary gains "Rescue branch".
- Artifact attribution (Fable P3): v2 called it not applicable, which was wrong; decision 20.

v3 to v4 (final closure reviews; fixes as the reviewers prescribed):
- A claim inside Git's per-worktree admin folder cannot span creation and removal (Astra D1); the claim lacked a process group (Fable P2); two writers shared one record (Fable P2): decision 6 moves records and claim to `<git common dir>/pi-subagents/<child id>/`, splits the record by writer, and adds an atomic takeover.
- The real child index stays stale after a private-index capture (Astra D2, Fable P1): decision 9 adds `git read-tree <capture>`; acceptance 8 now expects removal after capturing flagged files.
- A relative symlink can point into the parent checkout (Astra D3); dangling links that escape (Fable P3): decision 12 resolves every copied link from its new place.
- Nested artifact naming (Astra D4, Fable P2): decision 20. A no-op resume after a changed handoff (Astra D5): decision 10. Own range after a rescue, missing gitlink folders, legacy retry refusal with cleanup hints, and a parent reload keeping the claim (Fable P3): decisions 4, 8, 16, 6.

v4 to v5 (last review pass):
- Two contenders that both judged one claim stale could both end up owning it (Astra, P1, reproduced): decision 6 serializes takeover under `takeover/` with re-validation and creates claims complete; acceptance 9 names the interleaving.
- The sweep can delete the records of a no-change child before a resume (Fable P2): decision 6 adds the worktree sidecar, which decision 10 reads.
- Takeover retry, absolute common-dir paths, link checks after all copies, and how to clear a stuck claim (Fable P3): decisions 6 and 12.
