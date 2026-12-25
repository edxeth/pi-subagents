import { SessionManager } from "@earendil-works/pi-coding-agent";
import { ATTENTION_ALERT_MESSAGE_TYPE } from "../../src/alerts/alert-message.ts";
import subagentsExtension from "../../src/subagents.ts";
import { afterEach, assert, createTestDir, describe, it, join, mkdirSync, writeFileSync } from "../support/index.ts";
import { extensionContext } from "../support/extension-context.ts";
import { resetSubagentState } from "../support/running-subagents.ts";
import { SubagentsExtensionHost } from "../support/subagents-extension-host.ts";

async function alertNoticesAtSessionStart() {
	const dir = createTestDir();
	const agents = join(dir, "agents");
	mkdirSync(agents);
	writeFileSync(join(agents, "worker.md"), "---\nname: worker\ndescription: Works\n---\n\nBody.");
	process.env.PI_CODING_AGENT_DIR = dir;
	const host = new SubagentsExtensionHost();
	subagentsExtension(host.api);
	const ctx = extensionContext({ cwd: dir, hasUI: false, sessionManager: SessionManager.inMemory(dir) });
	await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);
	await host.shutdownSession(ctx);

	return host.sentMessages.filter((sent) => sent.message.customType === ATTENTION_ALERT_MESSAGE_TYPE).length;
}

void describe("needs-attention alerts in the extension", () => {
	afterEach(() => {
		resetSubagentState();
		delete process.env.PI_SUBAGENT_IDLE_ALERT;
		delete process.env.PI_SUBAGENT_DISABLE_OBSERVATION;
	});

	void it("come with observation in the parent: on with subagent_status, off with PI_SUBAGENT_DISABLE_OBSERVATION", async () => {
		process.env.PI_SUBAGENT_IDLE_ALERT = "not-a-limit";

		assert.equal(await alertNoticesAtSessionStart(), 1, "the installed alerts report the invalid limit");
		process.env.PI_SUBAGENT_DISABLE_OBSERVATION = "1";
		assert.equal(await alertNoticesAtSessionStart(), 0, "no alerts are installed");
	});
});
