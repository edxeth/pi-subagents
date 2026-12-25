import { existsSync } from "node:fs";
import { ATTENTION_ALERTS_PER_TASK, chargeAttentionAlert, remainingAttentionAlerts } from "../observation-ledger.ts";
import { registerSubagentStatusTool } from "../subagent-status-tool.ts";
import { getTaskBudgetSidecarPath, readTaskBudgetSidecar } from "../task-budget-sidecar.ts";
import { assert, createTestDir, describe, it, join } from "../../../test/support/index.ts";
import { extensionContext } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";

function noSessionChild(sessionFile: string) {
	const recorder = new ExtensionRecorder();
	const ctx = extensionContext({ mode: "tui" });
	registerSubagentStatusTool(recorder.api, () => true, { PI_SUBAGENT_SESSION: sessionFile });

	return {
		start: (reason: "startup" | "reload") => recorder.emit({ type: "session_start", reason }, ctx),
		task: (text: string) => recorder.emit({ type: "input", text, source: "interactive" }, ctx),
		shutdown: (reason: "quit" | "reload") => recorder.emit({ type: "session_shutdown", reason }, ctx),
	};
}

void describe("the attention alert count of one task (ADR 0006, Flow control)", () => {
	void it("of a no-session spawning child survives a reload, and a new task starts it over", () => {
		const sessionFile = join(createTestDir(), "child.jsonl");
		const first = noSessionChild(sessionFile);
		first.start("startup");
		first.task("the task");

		for (let index = 0; index < ATTENTION_ALERTS_PER_TASK; index += 1) chargeAttentionAlert();
		first.shutdown("reload");
		const reloaded = noSessionChild(sessionFile);
		reloaded.start("reload");

		assert.equal(remainingAttentionAlerts(), 0, "the alert count survives");
		const stored = readTaskBudgetSidecar(sessionFile);
		assert.equal(stored.kind === "ok" ? stored.budget.attentionAlerts : stored.kind, ATTENTION_ALERTS_PER_TASK);

		reloaded.task("the next task");
		assert.equal(remainingAttentionAlerts(), ATTENTION_ALERTS_PER_TASK, "a new task resets the alert count");
		reloaded.shutdown("quit");
	});

	void it("has a file only once something was spent: none for new task input, one at the first charge, none after a new task", () => {
		const sessionFile = join(createTestDir(), "child.jsonl");
		const child = noSessionChild(sessionFile);
		child.start("startup");
		child.task("the task");
		assert.equal(existsSync(getTaskBudgetSidecarPath(sessionFile)), false, "a reset alone writes nothing");

		chargeAttentionAlert();
		assert.equal(readTaskBudgetSidecar(sessionFile).kind, "ok", "the first charge writes it");

		child.task("the next task");
		assert.equal(existsSync(getTaskBudgetSidecarPath(sessionFile)), false, "a new task removes the old spend");
		child.shutdown("quit");
	});
});
