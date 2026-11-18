# src/worktree/AGENTS.md

- `src/worktree/liveness.ts` never compares process start times: `ps` prints them per time zone, locale and clock changes; a reused PID may only delay proof of stop, never give it.
- Run Git with `LC_ALL=C` wherever code matches Git's message text (gettext ignores `LANGUAGE` then), and match from the start of Git's `fatal:` line.
- Ask `git rev-parse` one question per call: it separates answers with newlines, which paths may contain.
- `GIT_CEILING_DIRECTORIES` handling in `src/worktree/paths.ts` mirrors `canonicalize_ceiling_entry` in Git's setup.c; keeping an entry Git drops hides a damaged `.git` and lets a launch fall back.
- A file in a worktree records folder (`src/worktree/record.ts`) is replaced by a rename, and `claim/` is created complete (a temporary folder renamed into place) and taken over only under `takeover/`: no reader may see a partial file or a claim without its owner.
- Only `removeCreatedParts` in `src/worktree/create.ts` deletes a branch, and only one its own creation made and no child ran on; every other path keeps branches.
- Worktree code never passes `--force` to `git worktree remove`, deletes recursively only a folder Git lost track of (the sweep, after the content check), and never runs a repository-wide `git worktree prune` (it drops other tools' stale worktrees): a refused removal keeps the folder, locked again, for a person or the sweep.
- `resolveFileToolPathAsPiDoes` in `src/worktree/guard.ts` mirrors Pi's `resolveToCwd` (`dist/core/tools/path-utils.js`, `normalizePath` and `UNICODE_SPACES` in `dist/utils/paths.js`); re-check it when Pi's path resolution changes.
- Capture and sweep accept a recorded worktree only as the exact top level of a registered linked worktree of the records folder's repository: a record holds only strings, and a corrupt one could point a capture at the parent checkout.
- Only a full object id (`requireObjectId` in `src/worktree/handoff.ts`) enters the handoff's shell command text; every other word goes through `quoteForShell`.
- `.worktreeinclude` copies check every destination folder with `lstat` before the first write: `mkdir` and `copyFile` follow links, so a tracked link on the way would redirect a copy into the parent checkout. An untracked nested repository is never copied: its `.git` would keep the worktree from ever being removed.
- `git worktree remove` deletes the folder before the registration, so a process the child left running can leave a folder Git lost track of; only the leftover sweep deletes such a folder (`src/worktree/unregistered-worktree.ts`), and only when the child branch holds all of its non-ignored content. The sweep never touches a worktree without a record.
