// WARNING: keep this module side-effect only and loaded first: a Pi child spawned from a test without PI_SUBAGENT_PI_COMMAND reruns this test file (getPiInvocation falls back to process.argv[1]) and recurses until the host runs out of memory.
if (process.env.PI_SUBAGENT_SESSION && process.argv.includes("--session")) {
	process.exit(0);
}
