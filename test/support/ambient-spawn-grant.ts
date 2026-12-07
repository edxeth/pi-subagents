import { afterEach, beforeEach } from "node:test";

export const ISOLATED_AMBIENT_SPAWN_KEYS = [
	"PI_SUBAGENT_AGENT",
	"PI_SUBAGENT_SPAWNABLE",
	"PI_SUBAGENT_SPAWN_BUDGET",
	"PI_SUBAGENT_SPAWN_DEPTH",
	"PI_SUBAGENT_SPAWN_WIDTH",
	"PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE",
	"PI_SUBAGENT_MAX_SPAWN_WIDTH",
] as const;

type SavedAmbientSpawnEnv = ReadonlyArray<readonly [string, string | undefined]>;

const savedAmbientSpawnEnvStack: SavedAmbientSpawnEnv[] = [];

let isolationInstalled = false;

function restoreAmbientSpawnEnv(saved: SavedAmbientSpawnEnv) {
	for (const [name, value] of saved) {
		if (value == null) delete process.env[name];
		else process.env[name] = value;
	}
}

export function isolateAmbientSpawnGrant() {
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

export function withoutAmbientSpawnGrant<T>(run: () => T) {
	const saved = ISOLATED_AMBIENT_SPAWN_KEYS.map((name) => [name, process.env[name]] as const);

	for (const [name] of saved) delete process.env[name];

	try {
		return run();
	} finally {
		restoreAmbientSpawnEnv(saved);
	}
}
