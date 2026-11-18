import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { parentMessageSink } from "../src/runtime/parent-delivery.ts";
import subagentsExtension from "../src/subagents.ts";
import { writeVerifiedRunManifest } from "../src/vf/run/types.ts";
import { afterEach, assert, createTestDir, describe, it } from "./support/index.ts";
import { extensionContext } from "./support/extension-context.ts";
import { resetSubagentStateForTest } from "./support/project.ts";
import { SubagentsExtensionHost } from "./support/subagents-extension-host.ts";
import { ADOPTION_SESSION_ID, adoptionManifest, seedSettledRun } from "./support/verified-run-adoption.ts";

function startHost(dir: string) {
	const agentsDir = join(dir, "agent-root", "agents");
	mkdirSync(agentsDir, { recursive: true });
	writeFileSync(join(agentsDir, "worker.md"), "---\nname: worker\ndescription: Works\n---\n\nBody.");
	process.env.PI_CODING_AGENT_DIR = join(dir, "agent-root");
	process.env.PI_ARTIFACT_PROJECT_ROOT = join(dir, "artifacts");
	const sessionManager = SessionManager.inMemory(dir);
	Object.defineProperty(sessionManager, "getSessionId", { value: () => ADOPTION_SESSION_ID });
	const run = new AbortController();

	const ctx = extensionContext({ cwd: dir, hasUI: false, sessionManager, isIdle: () => false, signal: run.signal });

	const host = new SubagentsExtensionHost();
	subagentsExtension(host.api);

	return { host, ctx };
}

function sendsOf(host: SubagentsExtensionHost, customType: string) {
	return host.sentMessages.filter(({ message }) => message.customType === customType).map(({ options }) => options);
}

async function until(condition: () => boolean, timeoutMs = 6000) {
	const deadline = Date.now() + timeoutMs;

	const probe = async () => {
		if (condition() || Date.now() >= deadline) return condition();

		await new Promise((done) => setTimeout(done, 50));

		return probe();
	};

	return probe();
}

const QUEUED_THEN_RECORDED = [
	{ triggerTurn: true, deliverAs: "steer" },
	{ triggerTurn: false, deliverAs: "steer" },
];

void describe("Escape keeps child results in the real extension", () => {
	afterEach(() => {
		resetSubagentStateForTest();
		delete process.env.PI_CODING_AGENT_DIR;
		delete process.env.PI_ARTIFACT_PROJECT_ROOT;
	});

	void it("records a child report that Escape cleared from the running parent's queue once the run settles", async () => {
		const { host, ctx } = startHost(createTestDir());
		await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);
		await host.emitAndCollect({ type: "agent_start" }, ctx);

		const report = { customType: "subagent_result", content: "report", display: true, details: {} };
		parentMessageSink(host.api).sendMessage(report, { triggerTurn: true, deliverAs: "steer" });
		await host.emitAndCollect({ type: "agent_settled", aborted: true }, ctx);

		assert.deepEqual(sendsOf(host, "subagent_result"), QUEUED_THEN_RECORDED);
		await host.shutdownSession(ctx);
	});

	void it("records a verified run's result that Escape cleared from the running parent's queue once the run settles", async () => {
		const dir = createTestDir();
		const { host, ctx } = startHost(dir);
		const runDir = seedSettledRun("run-escape-1", dir);
		const settled = adoptionManifest("run-escape-1", dir);
		const lease = { pid: process.pid, label: "fixture", startedAt: settled.createdAt, heartbeatAt: settled.createdAt };
		writeVerifiedRunManifest(runDir, { ...settled, state: "running", lease });

		await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);
		await host.emitAndCollect({ type: "agent_start" }, ctx);
		writeVerifiedRunManifest(runDir, { ...settled, lease });
		assert.ok(await until(() => sendsOf(host, "subagent_result").length > 0), "the watcher delivered the result");

		await host.emitAndCollect({ type: "agent_settled", aborted: true }, ctx);

		assert.deepEqual(sendsOf(host, "subagent_result"), QUEUED_THEN_RECORDED);
		await host.shutdownSession(ctx);
	});
});
