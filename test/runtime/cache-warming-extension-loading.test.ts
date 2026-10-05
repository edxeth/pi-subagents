import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { test } from "node:test";
import {
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionFactory,
	ExtensionRunner,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";

/**
 * Load a session the way a child does: its extension list either contains
 * pi-subagents or it does not. Delegated-wait warming wraps Pi's request
 * methods when the extension factory runs, so a changed prototype shows that
 * the supplement is registered. No model request is made.
 */
async function loadChildSession(
	t: TestContext,
	extensionFactories: ExtensionFactory[],
	childEnv: Record<string, string>,
) {
	const dir = await mkdtemp(join(tmpdir(), "pi-cache-warming-loading-"));
	await mkdir(join(dir, "agents"));
	await writeFile(
		join(dir, "agents", "worker.md"),
		"---\nname: worker\ndescription: Offline fixture\n---\nDo nothing.\n",
	);

	const saved = new Map(Object.keys(childEnv).map((key) => [key, process.env[key]]));

	saved.set("PI_CODING_AGENT_DIR", process.env.PI_CODING_AGENT_DIR);
	process.env.PI_CODING_AGENT_DIR = dir;
	Object.assign(process.env, childEnv);

	const settings = SettingsManager.inMemory({
		cacheWarming: "streaming",
		compaction: { enabled: false },
	});

	const loader = new DefaultResourceLoader({
		cwd: dir,
		agentDir: dir,
		settingsManager: settings,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		extensionFactories,
	});

	await loader.reload();

	const runtime = await ModelRuntime.create({
		authPath: join(dir, "auth.json"),
		modelsPath: null,
		modelsStorePath: join(dir, "models-store.json"),
		allowModelNetwork: false,
		refreshOnCreate: false,
	});

	const { session } = await createAgentSession({
		cwd: dir,
		agentDir: dir,
		modelRuntime: runtime,
		resourceLoader: loader,
		sessionManager: SessionManager.inMemory(dir),
		settingsManager: settings,
	});

	t.after(async () => {
		await session.extensionRunner?.emit({
			type: "session_shutdown",
			reason: "quit",
		});
		session.dispose();

		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}

		await rm(dir, { recursive: true, force: true });
	});

	return { loader };
}

const NESTED_CHILD_ENV = {
	PI_SUBAGENT_PARENT_SESSION: "/tmp/parent-session.jsonl",
};

/** Read a prototype method as a value without referencing it unbound. */
function prototypeMethod<K extends keyof T, T>(proto: T, key: K): T[K] {
	const descriptor = Object.getOwnPropertyDescriptor(proto, key);
	assert.ok(descriptor, "the method exists on the prototype");

	return descriptor.value;
}

void test("a child without pi-subagents has no supplemental delegated-wait warmer", async (t) => {
	const baseline = prototypeMethod(ExtensionRunner.prototype, "emit");
	const child = await loadChildSession(t, [], NESTED_CHILD_ENV);
	assert.equal(child.loader.getExtensions().errors.length, 0);
	assert.equal(prototypeMethod(ExtensionRunner.prototype, "emit"), baseline);
});
