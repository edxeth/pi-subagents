import { afterEach, beforeEach } from "node:test";

/**
 * Subagent spawn-grant variables a root session never has: grants, width and
 * depth ceilings, caller identity, and the width-ceiling marker are injected
 * into children at launch time. A test run from inside a subagent (or any
 * shell exporting them) must not leak that environment into suites that
 * exercise root-side launch policy, so registering the isolation clears these
 * keys around every test of the process and restores the exact prior values
 * afterward. Tests that exercise grant restrictions set the values they need
 * inside the test body, on top of this root-like baseline.
 *
 * Lineage markers (`PI_SUBAGENT_PARENT_SESSION`, `PI_SUBAGENT_SESSION`,
 * `PI_SUBAGENT_SURFACE`, `PI_SUBAGENT_NAME`) stay owned by env.ts, which
 * clears them around every test process-wide.
 *
 * Suites opt in explicitly. A registration is process-wide: node:test attaches
 * the hooks to the shared root suite, so in the combined `test/test.ts` run one
 * registration covers every suite in the process. Keep the harness support
 * suites at the end of `test/test.ts`: their own tests must not run before the
 * order-sensitive suites above them (see the timeout-wrap-up restart suite).
 */
export const ISOLATED_AMBIENT_SPAWN_KEYS = [
	"PI_SUBAGENT_AGENT",
	"PI_SUBAGENT_SPAWNABLE",
	"PI_SUBAGENT_SPAWN_BUDGET",
	"PI_SUBAGENT_SPAWN_DEPTH",
	"PI_SUBAGENT_SPAWN_WIDTH",
	"PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE",
] as const;

type SavedAmbientSpawnEnv = ReadonlyArray<readonly [string, string | undefined]>;

/**
 * One snapshot per open hook boundary. node:test runs same-suite before hooks
 * outer→inner and after hooks inner→outer (a root beforeEach fires again for
 * each nested `t.test`), so the most recently pushed snapshot is always the
 * first to restore. A single saved slot breaks this: the nested boundary
 * overwrites the outer snapshot and the outer afterEach cannot restore.
 */
const savedAmbientSpawnEnvStack: SavedAmbientSpawnEnv[] = [];

let isolationInstalled = false;

function restoreAmbientSpawnEnv(saved: SavedAmbientSpawnEnv): void {
	for (const [name, value] of saved) {
		if (value == null) delete process.env[name];
		else process.env[name] = value;
	}
}

/**
 * Register process-wide hooks that give every test of this process a
 * root-like spawn-grant baseline. Call it at the top of a test file whose
 * launch-policy assertions must not see the operator's ambient grant;
 * repeated calls register once.
 */
export function isolateAmbientSpawnGrant(): void {
	if (isolationInstalled) return;
	isolationInstalled = true;

	beforeEach(() => {
		savedAmbientSpawnEnvStack.push(ISOLATED_AMBIENT_SPAWN_KEYS.map((name) => [name, process.env[name]] as const));

		for (const [name] of savedAmbientSpawnEnvStack[savedAmbientSpawnEnvStack.length - 1]) delete process.env[name];
	});

	afterEach(() => {
		const saved = savedAmbientSpawnEnvStack.pop();

		if (saved === undefined) throw new Error("ambient spawn isolation: afterEach without a matching beforeEach");
		restoreAmbientSpawnEnv(saved);
	});
}

/**
 * Keep a statement that exercises a root-session launch independent of the
 * ambient subagent spawn grant, without waiting for the next test boundary.
 */
export function withoutAmbientSpawnGrant<T>(run: () => T): T {
	const saved = ISOLATED_AMBIENT_SPAWN_KEYS.map((name) => [name, process.env[name]] as const);

	for (const [name] of saved) delete process.env[name];

	try {
		return run();
	} finally {
		restoreAmbientSpawnEnv(saved);
	}
}
