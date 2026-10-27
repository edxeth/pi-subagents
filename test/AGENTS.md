# test/AGENTS.md

- Mirror `src/` ownership: a suite lives under the directory of the source it tests and is named after the behavior it tests; `test/support/` is split by fixture domain.
- `npm test` runs a suite only when `test/test.ts` imports it (`await import("./<domain>/<name>.test.ts")`) or the `test` script in `package.json` lists it. `check:dead-code` reports an unregistered suite as an unused file: register it, do not ignore it.
- Register tests with `void it(...)`, `void describe(...)`, or `void test(...)`: node:test tracks the returned promise itself, and `no-floating-promises` rejects a bare call. Await `t.test(...)` subtests inside a test body.
- A test that sends `kind: "question"` through the real child extension on the ask-and-end path arms the referenced 750 ms forced exit of `src/tools/question-outcome.ts`, which calls `process.exit` and silently ends the test worker after that case. Wrap such a case with `mockExit` and `drive` from `test/support/child-question.ts`, as `test/tools/tree-messaging.test.ts` does.
- A test that probes a dynamic result shape casts at that assertion (with the safety comment the anti-slop lint demands); the file keeps type checking.
- A fixture that starts a process in its own process group must keep a parent alive to reap it (pattern: `useDetachedTmux` in `test/runtime/worktree-resume-start.test.ts`). `src/worktree/liveness.ts` counts a zombie as a live group member, so an unreaped fixture keeps a worktree "not proven stopped" and the test fails under a runner that reaps orphans late.
