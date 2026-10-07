// If a production path under test ever spawns this test process as a pi child
// (the getPiInvocation fallback uses process.argv[1] — this very test file —
// when PI_SUBAGENT_PI_COMMAND is unset), running the suite again would recurse
// detached until the host runs out of memory (2026-10-07 OOM incident, 12,133
// children). Every pi-child spawn shape carries both markers: the child env
// sets PI_SUBAGENT_SESSION (resume-env.ts, launch-coordinator.ts,
// timeout-wrap-up.ts) and the child argv contains --session (buildResumePiArgs,
// prep.ts). Exit before any test registers; keep this module side-effect only.
if (process.env.PI_SUBAGENT_SESSION && process.argv.includes("--session")) {
	process.exit(0);
}
