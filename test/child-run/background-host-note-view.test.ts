import { afterEach, describe, it } from "node:test";
import { routeSubagentOutcome } from "../../src/child-run/result-router.ts";
import {
	formatSubagentBatchLines,
	formatSubagentCompletionLines,
	renderSubagentCompletionText,
} from "../../src/messaging/tool/completion-view.ts";
import { registerSubagentMessageRenderers } from "../../src/messaging/tool/message-renderers.ts";
import { formatElapsed } from "../../src/text/elapsed-format.ts";
import { buildBatchToolResult } from "../../src/launch/tool/subagent-batch-launch.ts";
import type { RunningSubagent, SubagentResult } from "../../src/types.ts";
import { assert } from "../support/index.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { RENDER_KEY_HINTS, rendererTheme } from "../support/theme.ts";
import { stripAnsi } from "../support/overlay-harness.ts";
import { recordingParent } from "../support/parent-messages.ts";
import { resetSubagentState, setRunningSubagent } from "../support/running-subagents.ts";
import { waitForSubagent } from "../../src/wiring.ts";

type ParentMessage = ReturnType<typeof recordingParent>["sent"][number];

const REASON = "herdr-core terminal t7 reports no program pid";

const WARNING = "runs as a plain process, not in a herdr-core terminal";

const theme = rendererTheme();

const EXPANDED = { expanded: true, ...RENDER_KEY_HINTS };

const LONG_SUMMARY = Array.from({ length: 40 }, (_, index) => `Report line ${index + 1}.`).join("\n");

function warnings(view: string) {
	return view.split(WARNING).length - 1;
}

function child(name: string, result: Partial<SubagentResult>) {
	const sessionFile = `/tmp/${name}.jsonl`;

	const full: SubagentResult = {
		name,
		task: "Investigate",
		summary: "Done.",
		sessionFile,
		exitCode: 0,
		elapsed: 3,
		...result,
	};

	const running: RunningSubagent = {
		id: `${name}-${Math.random()}`,
		name,
		task: full.task,
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		startTime: Date.now(),
		sessionFile,
		completionPromise: Promise.resolve(full),
	};

	return { running, result: full };
}

function routed(name: string, result: Partial<SubagentResult>) {
	const { running, result: full } = child(name, result);
	setRunningSubagent(running);
	const parent = recordingParent();
	routeSubagentOutcome({ pi: parent.pi, running, result: full, formatElapsed, updateWidget: () => {} });
	const [sent] = parent.sent;
	assert.ok(sent, "the router sent a message to the parent");

	return sent;
}

function renderedMessage(sent: ParentMessage) {
	const recorder = new ExtensionRecorder();
	registerSubagentMessageRenderers(recorder.api);

	const message = {
		role: "custom" as const,
		customType: sent.customType,
		content: sent.content,
		display: sent.display,
		details: sent.details,
		timestamp: 1_700_000_000_000,
	};

	const lines = recorder
		.renderCustomMessage(sent.customType, message, { ...EXPANDED, outputPad: 1 }, theme)
		?.render(400);

	assert.ok(lines, `the ${sent.customType} renderer renders the message`);

	return lines.map(stripAnsi).join("\n");
}

function awaited(name: string, result: Partial<SubagentResult>) {
	const { running } = child(name, result);
	setRunningSubagent(running);

	return waitForSubagent({ id: running.id });
}

function launchedChild(name: string) {
	return { name, task: "Investigate", title: "Child report", agent: "worker", blocking: true };
}

void describe("the plain-process warning in the parent's terminal", () => {
	afterEach(() => resetSubagentState());

	void it("shows it once in a detached help request", () => {
		const sent = routed("ping-child", {
			ping: { name: "ping-child", message: "Which API version?" },
			backgroundHostFallback: REASON,
		});

		const view = renderedMessage(sent);
		assert.equal(sent.customType, "subagent_ping");
		assert.match(view, /Which API version\?/);
		assert.equal(warnings(view), 1, view);
	});

	void it("shows it once in a detached final result", () => {
		const view = renderedMessage(routed("done-child", { backgroundHostFallback: REASON }));

		assert.match(view, /Done\./);
		assert.equal(warnings(view), 1, view);
	});

	void it("shows it once below a long awaited final result, as the subagent and a synchronous resume render it", async () => {
		const waited = await awaited("long-child", { summary: LONG_SUMMARY, backgroundHostFallback: REASON });

		const subagentView = stripAnsi(formatSubagentCompletionLines(waited, EXPANDED, theme).join("\n"));

		const resumeView = renderSubagentCompletionText(waited, EXPANDED, theme).render(400).map(stripAnsi).join("\n");

		for (const view of [subagentView, resumeView]) {
			assert.match(view, /Report line 40\./);
			assert.equal(warnings(view), 1, view);
			assert.ok(view.indexOf(WARNING) > view.indexOf("Report line 40."), "the warning follows the report");
		}
	});

	void it("shows it once, under the batch child whose run fell back", async () => {
		const fellBack = await awaited("plain-child", { summary: "Plain report.", backgroundHostFallback: REASON });
		const hosted = await awaited("hosted-child", { summary: "Hosted report." });

		const batch = buildBatchToolResult(
			[
				{ child: launchedChild("plain-child"), result: fellBack },
				{ child: launchedChild("hosted-child"), result: hosted },
			],
			"",
		);

		const view = stripAnsi(formatSubagentBatchLines(batch, undefined, EXPANDED, theme).join("\n"));

		assert.equal(warnings(view), 1, view);
		assert.ok(view.indexOf(WARNING) > view.indexOf("Plain report."), "under the child that fell back");
		assert.ok(view.indexOf(WARNING) < view.indexOf("Hosted report."), "not under the hosted child");
	});

	void it("shows nothing when the last run was hosted", async () => {
		const waited = await awaited("hosted-child", {});

		assert.equal(warnings(stripAnsi(formatSubagentCompletionLines(waited, EXPANDED, theme).join("\n"))), 0);
		assert.equal(
			warnings(renderedMessage(routed("hosted-ping", { ping: { name: "hosted-ping", message: "Help?" } }))),
			0,
		);
	});
});
