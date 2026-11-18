import {
	type AgentSession,
	DefaultResourceLoader,
	type ExtensionFactory,
	SessionManager,
	SettingsManager,
	createAgentSession,
} from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";

type SessionSettings = Parameters<typeof SettingsManager.inMemory>[0];

async function createSession(factories: ExtensionFactory[], dir: string, settings: SessionSettings) {
	const settingsManager = SettingsManager.inMemory(settings);

	const resourceLoader = new DefaultResourceLoader({
		cwd: dir,
		agentDir: dir,
		settingsManager,
		noExtensions: true,
		extensionFactories: factories,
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

	return session;
}

export async function stopSession(session: AgentSession) {
	await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
	session.dispose();
}

export async function loadRegisteredToolNames(factories: ExtensionFactory[], dir: string) {
	const session = await createSession(factories, dir, {});

	try {
		return new Set(session.getAllTools().map((tool) => tool.name));
	} finally {
		await stopSession(session);
	}
}

export async function startSession(factories: ExtensionFactory[], dir: string, settings: SessionSettings = {}) {
	const session = await createSession(factories, dir, settings);

	await session.bindExtensions({});

	return session;
}

export async function startRun(session: AgentSession, dir: string) {
	await session.extensionRunner.emitBeforeAgentStart({ messageType: "user", prompt: "" }, { cwd: dir });
}
