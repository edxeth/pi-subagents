# Vendored anti-slop Oxlint plugin

Installed path: `tools/oxlint/anti-slop/` (entry point `index.ts` beside this file, registered in `.oxlintrc.json`).

## Source identity

- Source: the `install-anti-slop` agent skill bundle, copied with its `scripts/install.mjs`.
- Bundle path at install time: `/home/devkit/.pi/agent/skills/install-anti-slop/assets/anti-slop`. That path is outside Git and can change.
- Bundle file modification time: 2026-09-11 (the files were not modified afterwards).
- Install date: 2026-10-04.
- Source repository and commit: **unknown**. The bundle is not a Git checkout and carries no revision marker. This record does not guess one.
- Nested `vendor/eslint-stylistic/UPSTREAM.md` and `vendor/eslint-stylistic/LICENSE` come with the bundle and are kept verbatim. They record the ESLint Stylistic commit `435c3ea0fd26a5fef9042c4b36b6e165fbbf8d08` for the vendored padding rule only.
- This `UPSTREAM.md` is the only file in the directory that is not part of the bundle. The manifest and the pristine archive below cover the 38 bundle files and exclude it.

## Recoverable pristine snapshot

- `tools/oxlint/anti-slop.sha256` lists the SHA-256 of the 38 bundle files as installed (the BASE). From the repository root, run `cd tools/oxlint && sha256sum -c anti-slop.sha256` to compare the tree against BASE. The check does not detect added files. Exactly one mismatch is expected: `anti-slop/shared/dictionary-types.ts`, the named local deviation below. Any other mismatch is drift.
- `tools/oxlint/anti-slop.pristine.tar.gz` is a deterministic archive of those 38 files (sorted names, mtime 0, owner 0, `gzip -n`). Its SHA-256 is `2b77956668e06c0bb2ac933c3ffa63a7ec5cc5139db38738ee7f1eb1d5013bca`. Restore the bundle bytes with `tar -xzf tools/oxlint/anti-slop.pristine.tar.gz -C <empty-dir>`. Compare a future upstream drop against the extracted tree.
- At install time the installed tree was byte-identical to the bundle (`diff -r` clean). The manifest and the archive keep recording that BASE. Do not regenerate them to hide the local deviation; compare against them to see it.

## Tooling coverage

- Oxlint and Oxfmt do not touch this directory (`ignorePatterns` in `.oxlintrc.json`; the format scripts only target `src test scripts`).
- Fallow analyzes the generic plugin files. `.fallowrc.json` ignores only `effect/**`. The generic plugin is repository-owned code, so Fallow findings in it are fixed in place, not suppressed or excluded. The one finding it had (unused export `isPopulatedObjectExpression`) is fixed by the local deviation below.
- The Effect rules under `effect/` are installed but not registered, because the repository does not depend on `effect`.

## Deviations from the bundle

One intentional local deviation from the BASE bundle:

- `shared/dictionary-types.ts`: removed the exported function `isPopulatedObjectExpression`. Nothing in the bundle references it (checked across the pristine archive: only the definition exists), and Fallow reports it as an unused export. This is the only difference from BASE. A future upstream drop that still contains the function should have it removed again, or the unused-export finding returns.

Repository policy lives in `.oxlintrc.json` (all 18 generic anti-slop rules registered in `index.ts`, plus native `oxc/no-accumulating-spread`, all at `error`), not in the vendored files.

## Updating

Follow `references/update.md` of the `install-anti-slop` skill. Stage the incoming bundle outside this tree, compare it against the manifest and the pristine archive, and refresh `anti-slop.sha256`, `anti-slop.pristine.tar.gz`, and this file together.
