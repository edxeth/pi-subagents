import {
	DefaultResourceLoader,
	SessionManager,
	SettingsManager,
	createAgentSession,
} from "@earendil-works/pi-coding-agent";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { extensionContext } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";
import { createIsolatedModelRuntime } from "../../../test/support/model-runtime.ts";
import { assert, createTestDir, describe, it } from "../../../test/support/index.ts";
import { jobsData } from "../../jobs/overlay/jobs-view.ts";
import { job, owner } from "../../jobs/overlay/test/jobs-overlay.fixture.ts";
import { letterSender } from "../letter-sender-bridge.ts";

const ENTRY = fileURLToPath(new URL("../../index.ts", import.meta.url));

const CHILD_ENTRY = fileURLToPath(new URL("../../child/subagent-done.ts", import.meta.url));

// WARNING: the extension registers nothing without an agent definition: a private config dir with one enabled agent, never the developer's ~/.pi/agent.
function privateAgentDir(dir: string) {
	const configDir = join(dir, "agent-root");

	mkdirSync(join(configDir, "agents"), { recursive: true });
	writeFileSync(
		join(configDir, "agents", "worker.md"),
		"---\nname: worker\ndescription: Worker for the bridge test\n---\n\nWorker body.",
	);

	return configDir;
}

async function loadEntrypoints(paths: string[], dir: string) {
	const settingsManager = SettingsManager.inMemory({});
	const agentDir = privateAgentDir(dir);

	process.env.PI_CODING_AGENT_DIR = agentDir;

	const resourceLoader = new DefaultResourceLoader({
		cwd: dir,
		agentDir,
		settingsManager,
		noExtensions: true,
		additionalExtensionPaths: paths,
	});

	await resourceLoader.reload();
	assert.deepEqual(resourceLoader.getExtensions().errors, []);

	const { session } = await createAgentSession({
		cwd: dir,
		agentDir,
		resourceLoader,
		sessionManager: SessionManager.inMemory(dir),
		settingsManager,
		modelRuntime: await createIsolatedModelRuntime(),
	});

	return session;
}

function childEnv(dir: string) {
	return {
		PI_SUBAGENT_SESSION: join(dir, "child.jsonl"),
		PI_SUBAGENT_PARENT_INBOX: join(dir, "parent.inbox"),
		PI_SUBAGENT_NAME: "api-builder",
		PI_SUBAGENT_AGENT: "worker",
		PI_SUBAGENT_TREE_DIR: join(dir, "tree"),
	};
}

// WARNING: the overlay's send about a child's job must end in the published sender's own refusal, never in "cannot message its subagents".
async function overlaySendsThroughTheBridge() {
	const send = letterSender();

	assert.ok(send, "a sender is published");
	const ctx = extensionContext();
	let refusal = "";

	try {
		await send(ctx, { to: "m-api-builder", body: "probe", kind: "request" }, undefined);
	} catch (error) {
		refusal = error instanceof Error ? error.message : String(error);
	}

	const data = jobsData(new ExtensionRecorder().api, ctx);
	const child = job("j-0002", "running", Date.now(), owner("api-builder", 1));
	const result = await data.send(child, "probe", { kind: "empty" }, new AbortController().signal);

	assert.notEqual(refusal, "", "the probe reached the published sender's checks");
	assert.deepEqual(result, { kind: "error", text: `Not sent: ${refusal.replace(/^Refused: /, "")}` });
}

void describe("the letter sender the /jobs overlay uses, across extension entries Pi loads with separate module caches", () => {
	void it("reaches the overlay from the real entrypoints in a nested session, and goes at its session's shutdown", async () => {
		const dir = createTestDir();
		const env = childEnv(dir);

		Object.assign(process.env, env);

		try {
			const session = await loadEntrypoints([ENTRY, CHILD_ENTRY], dir);

			assert.ok(session.extensionRunner?.getCommand("jobs"), "the overlay is registered");
			await overlaySendsThroughTheBridge();
			await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
			assert.equal(letterSender(), undefined, "withdrawn at the owner's shutdown");
		} finally {
			for (const name of [...Object.keys(env), "PI_CODING_AGENT_DIR"]) delete process.env[name];
		}
	});

	void it("reaches the overlay in a top-level session", async () => {
		const dir = createTestDir();
		const session = await loadEntrypoints([ENTRY], dir);

		try {
			assert.ok(session.extensionRunner?.getCommand("jobs"), "the overlay is registered");
			await overlaySendsThroughTheBridge();
		} finally {
			await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
			delete process.env.PI_CODING_AGENT_DIR;
		}

		assert.equal(letterSender(), undefined);
	});
});
