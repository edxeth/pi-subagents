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

/**
 * pi-subagents routes every child result through the Escape-safe steer
 * (`src/runtime/steer-survives-escape.ts`): a result Pi queued while the TUI
 * parent ran, and that Escape then cleared, is recorded again without a turn
 * when the stopped run settles. The real extension is driven through its events.
 */

function startHost(dir: string) {
	const agentsDir = join(dir, "agent-root", "agents");
	mkdirSync(agentsDir, { recursive: true });
	writeFileSync(join(agentsDir, "worker.md"), "---\nname: worker\ndescription: Works\n---\n\nBody.");
	process.env.PI_CODING_AGENT_DIR = join(dir, "agent-root");
	process.env.PI_ARTIFACT_PROJECT_ROOT = join(dir, "artifacts");
	const sessionManager = SessionManager.inMemory(dir);
	Object.defineProperty(sessionManager, "getSessionId", { value: () => ADOPTION_SESSION_ID });
	const run = new AbortController();

	// A TUI parent in the middle of an agent loop.
	const ctx = extensionContext({ cwd: dir, hasUI: false, sessionManager, isIdle: () => false, signal: run.signal });

	const host = new SubagentsExtensionHost();
	subagentsExtension(host.api);

	return { host, ctx };
}

/** Send options of every message the host sent with `customType`, in order. */
function sendsOf(host: SubagentsExtensionHost, customType: string) {
	return host.sentMessages.filter(({ message }) => message.customType === customType).map(({ options }) => options);
}

async function until(condition: () => boolean, timeoutMs = 6000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;

	const probe = async (): Promise<boolean> => {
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
		// A run still in progress at session start, owned by a live supervisor: the parent adopts and watches it.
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
