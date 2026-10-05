import {
	DefaultResourceLoader,
	type ExtensionFactory,
	SessionManager,
	SettingsManager,
	createAgentSession,
} from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";

/**
 * Start an in-memory SDK session with one extension and return the names of
 * every tool the session knows. The SDK supplies the real `ExtensionAPI`, so a
 * registration that throws surfaces as a load error here. The session is shut
 * down before returning, which releases process-wide hooks the extension
 * installs on session start.
 */
export async function loadRegisteredToolNames(factory: ExtensionFactory, dir: string): Promise<Set<string>> {
	const settingsManager = SettingsManager.inMemory();

	const resourceLoader = new DefaultResourceLoader({
		cwd: dir,
		agentDir: dir,
		settingsManager,
		noExtensions: true,
		extensionFactories: [factory],
	});

	await resourceLoader.reload();
	assert.deepEqual(resourceLoader.getExtensions().errors, []);

	const { session } = await createAgentSession({
		cwd: dir,
		agentDir: dir,
		resourceLoader,
		sessionManager: SessionManager.inMemory(dir),
		settingsManager,
	});

	try {
		return new Set(session.getAllTools().map((tool) => tool.name));
	} finally {
		await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
	}
}
