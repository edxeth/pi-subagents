import {
	type AgentSession,
	DefaultResourceLoader,
	type ExtensionFactory,
	SessionManager,
	SettingsManager,
	createAgentSession,
} from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";

/** The settings of an in-memory session, as `SettingsManager.inMemory` takes them. */
type SessionSettings = Parameters<typeof SettingsManager.inMemory>[0];

/**
 * An in-memory SDK session with these extensions, loaded in this order. The SDK supplies the real `ExtensionAPI`,
 * runner and tool registry, and builds Pi's built-in tools from `settings`, so a registration that throws surfaces
 * as a load error here.
 */
async function createSession(
	factories: ExtensionFactory[],
	dir: string,
	settings: SessionSettings,
): Promise<AgentSession> {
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

/** Shut a session down, which releases process-wide hooks its extensions install on session start. */
export async function stopSession(session: AgentSession): Promise<void> {
	await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
	session.dispose();
}

/**
 * Load these extensions, in this order, into an in-memory SDK session that never starts, and return the name of every
 * tool the session knows. Fails on any extension load error, such as one tool name that two extensions register. No
 * `session_start` runs, so no extension hands this session's context to process-wide state that outlives the test.
 */
export async function loadRegisteredToolNames(factories: ExtensionFactory[], dir: string): Promise<Set<string>> {
	const session = await createSession(factories, dir, {});

	try {
		return new Set(session.getAllTools().map((tool) => tool.name));
	} finally {
		await stopSession(session);
	}
}

/** A session as Pi starts one: created, then its extensions' `session_start` handlers run. The caller stops it. */
export async function startSession(
	factories: ExtensionFactory[],
	dir: string,
	settings: SessionSettings = {},
): Promise<AgentSession> {
	const session = await createSession(factories, dir, settings);

	await session.bindExtensions({});

	return session;
}

/** Run the extensions' `before_agent_start` handlers, in load order, as Pi does when a prompt starts a run. */
export async function startRun(session: AgentSession, dir: string): Promise<void> {
	await session.extensionRunner.emitBeforeAgentStart({ messageType: "user", prompt: "" }, { cwd: dir });
}
