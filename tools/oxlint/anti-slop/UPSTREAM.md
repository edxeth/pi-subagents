# Vendored anti-slop Oxlint plugin

Installed path: `tools/oxlint/anti-slop/` (entry point `index.ts` beside this file, registered in `.oxlintrc.json`).

## Source identity

- Source: the `install-anti-slop` agent skill bundle, copied with its `scripts/install.mjs`.
- Bundle path at install time: `/home/devkit/.pi/agent/skills/install-anti-slop/assets/anti-slop`. That path is outside Git and can change.
- Bundle file modification time: 2026-10-14 (the files were not modified afterwards).
- Install date: 2026-10-04 (bundle of 2026-09-11). Updated 2026-11-18 to the bundle of 2026-10-14 (see "Update history").
- Source repository and commit: **unknown**. The bundle is not a Git checkout and carries no revision marker. This record does not guess one.
- Nested `vendor/eslint-stylistic/UPSTREAM.md` and `vendor/eslint-stylistic/LICENSE` come with the bundle and are kept verbatim. They record the ESLint Stylistic commit `435c3ea0fd26a5fef9042c4b36b6e165fbbf8d08` for the vendored padding rule only.
- This `UPSTREAM.md` is the only file in the directory that is not part of the bundle. The manifest and the pristine archive below cover the 38 bundle files and exclude it.

## Recoverable pristine snapshot

- `tools/oxlint/anti-slop.sha256` lists the SHA-256 of the 38 files of the 2026-10-14 bundle (the BASE since the 2026-11-18 update). From the repository root, run `cd tools/oxlint && sha256sum -c anti-slop.sha256` to compare the tree against BASE. The check does not detect added files. Exactly two mismatches are expected: `anti-slop/shared/dictionary-types.ts` and `anti-slop/vendor/eslint-stylistic/padding-line-options.d.ts`, the named local deviations below. Any other mismatch is drift.
- `tools/oxlint/anti-slop.pristine.tar.gz` is a deterministic archive of those 38 files (sorted names, mtime 0, owner 0, `gzip -n`). Its SHA-256 is `ab9dde61071ae7e58ffb2fa1e7c4b049b6a3ff7c803de1f819d9c55924e5858b`. Rebuild it from a directory holding the bundle as `anti-slop/`: `find anti-slop -type f | LC_ALL=C sort > list && tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner --format=gnu --mode=u=rw,go=r -cf - -T list | gzip -n -9` (this command reproduced the previous archive byte for byte), and the manifest with `xargs -d '\n' sha256sum < list`. Restore the bundle bytes with `tar -xzf tools/oxlint/anti-slop.pristine.tar.gz -C <empty-dir>`. Compare a future upstream drop against the extracted tree.
- At install time the installed tree was byte-identical to the bundle (`diff -r` clean). After the 2026-11-18 update it differs from the 2026-10-14 bundle only in the deviations below (`diff -rq` against a staged copy). The manifest and the archive record that BASE. Do not regenerate them to hide the local deviations; compare against them to see them.

## Tooling coverage

- Oxlint and Oxfmt do not touch this directory (`ignorePatterns` in `.oxlintrc.json`; the format scripts only target `src test scripts`).
- Fallow analyzes the generic plugin files. `.fallowrc.json` ignores only `effect/**`. The generic plugin is repository-owned code, so Fallow findings in it are fixed in place, not suppressed or excluded. Its findings (unused export `isPopulatedObjectExpression`; since the 2026-10-14 bundle, the unused option types in `padding-line-options.d.ts`) are fixed by the local deviations below.
- The Effect rules under `effect/` are installed but not registered, because the repository does not depend on `effect`.

## Deviations from the bundle

Two intentional local deviations from the BASE bundle:

- `shared/dictionary-types.ts`: removed the exported function `isPopulatedObjectExpression`. Nothing in the bundle references it (checked across the pristine archive: only the definition exists), and Fallow reports it as an unused export. A future upstream drop that still contains the function should have it removed again, or the unused-export finding returns.
- `vendor/eslint-stylistic/padding-line-options.d.ts`: removed the exported types `StatementOption`, `PaddingLineBetweenStatementsSchema0`, `PaddingLineBetweenStatementsRuleOptions` and `RuleOptions`. Since the 2026-10-14 bundle, `padding-line-between-statements.ts` imports `PaddingType`, `SelectorOption` and `StatementMatcher` instead of `RuleOptions` and `StatementOption` (it defines its own `PolicyOptions`), so nothing references that chain and Fallow reports each type as unused (removing only `RuleOptions` exposes the next one). The rest of the generated file is unchanged. A future upstream drop that still contains those types should have them removed again unless the vendored rule imports them again.

These are the only differences from BASE.

## Update history

- 2026-11-18: three-way merge from BASE (2026-09-11 bundle, the previous pristine archive) to INCOMING (2026-10-14 bundle, staged with `scripts/install.mjs`). Incoming added no file and removed none (38 files both sides).
  - Only incoming changed, applied verbatim: `rules/require-readable-spacing.ts`, `vendor/eslint-stylistic/padding-line-between-statements.ts`, `vendor/eslint-stylistic/UPSTREAM.md`.
  - Only local changed, kept: `shared/dictionary-types.ts` (incoming still equals BASE there and still contains the unused function).
  - Unchanged on both sides, newly edited: `vendor/eslint-stylistic/padding-line-options.d.ts`. The incoming padding rule stopped importing its option types, which made `npm run check:dead-code` fail; the dead types are removed as a second local deviation (see "Deviations from the bundle").
  - Behavior: `require-readable-spacing` now lets consecutive single-line `const`/`let`/`var`/`using` bindings (exported or not) form one group at any scope, module scope included, where the old policy demanded a blank line between module-scope statements. A binding with its own leading comment starts a new group and still needs a blank line before it. The rule only relaxes: it reported no new finding in owned code, and `npm run lint:fix` changed nothing. The vendored padding factory gained an optional second argument, `statementTypes`, for caller-defined statement types.
  - Tests: `test/tooling/anti-slop-oxlint.test.ts` covers the module-scope binding group (fails with the BASE rule) and the documented-binding break.
  - No lint, Fallow or dependency configuration change.

Repository policy lives in `.oxlintrc.json` (all 18 generic anti-slop rules registered in `index.ts`, plus native `oxc/no-accumulating-spread`, all at `error`), not in the vendored files.

## Updating

Follow `references/update.md` of the `install-anti-slop` skill. Stage the incoming bundle outside this tree, compare it against the manifest and the pristine archive, and refresh `anti-slop.sha256`, `anti-slop.pristine.tar.gz`, and this file together.
