# verify on the ticket 15 merge (5a3cecb90, tree f6f07244)

Two runs, same tree, both serialized and alone on the machine.

1. `verify-f6f07244-first-run-tmp-quota-fail.log`: exit 1, 3390 pass, 1 fail. The failure is
   `test/launch/shell-command-runtime.test.ts` "starts intended children under Bun-compiled parents
   regardless of executable name": `bun build --compile` could not write its executable under `/tmp`
   (`EDQUOT: Disk quota exceeded`). `/tmp` is a tmpfs mounted with `usrquota`, and the user's other
   sessions hold about 16 GB there (directories unrelated to this feature, some modified during the run).
   Not a code defect: the same file passes 3/3 alone with `TMPDIR=/home/devkit/tmp-verify`.
2. `verify-f6f07244.log`: exit 0, 3391 pass, 5 skipped (pre-existing), 0 fail, 802 s, run with
   `TMPDIR=/home/devkit/tmp-verify` (the home disk) and every `PI_SUBAGENT_*` variable unset.

Nothing else was deleted or changed: the other sessions' `/tmp` directories were left alone.
