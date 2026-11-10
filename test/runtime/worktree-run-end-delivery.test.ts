import { chmodSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, describe, it } from "node:test";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { routeSubagentOutcome } from "../../src/runtime/result-router.ts";
import type { SubagentToolResult } from "../../src/runtime/state.ts";
import {
	launchBackgroundSubagent,
	setRunningSubagentForTest,
	waitForSubagentForTest,
	watchBackgroundSubagent,
} from "../../src/runtime/wiring.ts";
import { finishWorktreeRun } from "../../src/runtime/worktree-run-end.ts";
import {
	getWorktreeSidecarPath,
	readWorktreeSidecar,
	writeWorktreeSidecar,
} from "../../src/session/worktree-sidecar.ts";
import type { RunningSubagent, SubagentResult } from "../../src/types.ts";
import { readRecord } from "../../src/worktree/record.ts";
import { gitLine, isolateGitForSuite } from "../support/git-repository.ts";
import {
	formatSubagentBatchLines,
	formatSubagentCompletionLines,
	registerSubagentMessageRenderers,
} from "../../src/tools/message-renderers.ts";
import { buildBatchToolResult } from "../../src/tools/subagent-batch-launch.ts";
import { assert, ExtensionRecorder, resetSubagentStateForTest } from "../support/index.ts";
import { RENDER_KEY_HINTS, rendererTheme } from "../support/theme.ts";
import { stripAnsi } from "../tools/overlay-harness.ts";
import { killFixtureGroups } from "../support/process-fixtures.ts";
import { type Fixture, launchContext, params } from "../support/worktree-launch.ts";
import {
	CHANGE_FILES,
	childExited,
	exitedResult,
	launchBackground,
	startWriter,
	useFakePi,
	worktreeOf,
} from "../support/worktree-run-end.ts";
import { recordingParent } from "./parent-messages.ts";

/**
 * Delivery of the run end of a worktree child: the parent
 * reads the handoff block or the kept-folder notice in every outcome, also
 * when the child produced no report of its own, and the worktree sidecar
 * counts a handoff with changes as delivered only once a steer, a wait, or a
 * join actually handed it to the parent.
 */

/** A budget kill of a child that wrote no final report: the summary is the runtime's own diagnostic. */
const TIMED_OUT_WITHOUT_REPORT: Partial<SubagentResult> = {
	summary: "Background agent exited with code 143",
	summarySource: "runtime",
	exitCode: 143,
	timedOut: "timeout",
	timedOutAfter: 60,
};

/** A provider error after exhausted retries, before the child wrote a report. */
const PROVIDER_ERROR_WITHOUT_REPORT: Partial<SubagentResult> = {
	summary: "Background agent exited without output",
	summarySource: "runtime",
	exitCode: 0,
	errorMessage: "rate limited",
};

/** A worktree child that changed files and exited, ended with `outcome`; not routed yet. */
async function endedRun(fixture: Fixture, outcome: Partial<SubagentResult>) {
	useFakePi(CHANGE_FILES);
	const running = await launchBackground(fixture);
	await childExited(running);

	return { running, result: await finishWorktreeRun(running, exitedResult(running, outcome)) };
}

function routedText(running: RunningSubagent, result: SubagentResult): string {
	const parent = recordingParent();

	routeSubagentOutcome({ pi: parent.pi, running, result, formatElapsed: String, updateWidget: () => {} });
	assert.equal(parent.sent.length, 1, "the parent receives one message");

	return parent.sent[0].content;
}

/** Register a worktree child that changed files and exited, ended with `outcome` when a wait collects it. */
async function waitableRun(outcome: Partial<SubagentResult>): Promise<RunningSubagent> {
	useFakePi(CHANGE_FILES);
	const running = await launchBackground(startWriter("background"));
	await childExited(running);
	setRunningSubagentForTest(running);
	running.completionPromise = finishWorktreeRun(running, exitedResult(running, outcome));

	return running;
}

const theme = rendererTheme();

/** The text of a tool result. */
function textOf(waited: SubagentToolResult): string {
	const [block] = waited.content;

	assert.ok(block?.type === "text", "a wait returns text");

	return block.text;
}

/** Wait for a registered child through the wait interface; returns the text the parent read. */
async function waitedText(running: RunningSubagent): Promise<string> {
	return textOf(await waitForSubagentForTest({ id: running.id }));
}

function assertHandoffDelivered(text: string, running: RunningSubagent): void {
	assert.match(text, /## Worktree handoff/);
	assert.match(text, /top\.txt/);
	assert.equal(readWorktreeSidecar(running.sessionFile)?.handoffWithChangesDelivered, true);
}

void describe("delivering the end of a worktree child's run", () => {
	isolateGitForSuite();
	afterEach(() => {
		killFixtureGroups();
		resetSubagentStateForTest();
	});

	void it("routes the handoff of a child that timed out without a report, keeping the runtime diagnostic out of the partial work", async () => {
		const { running, result } = await endedRun(startWriter("background"), TIMED_OUT_WITHOUT_REPORT);

		const text = routedText(running, result);

		assertHandoffDelivered(text, running);
		assert.match(text, /It produced no output before it stopped\./);
		assert.doesNotMatch(text, /exited with code 143/, "the runtime diagnostic is not shown as the child's work");
	});

	void it("routes the handoff of a child that failed on a provider error without a report", async () => {
		const { running, result } = await endedRun(startWriter("background"), PROVIDER_ERROR_WITHOUT_REPORT);

		const text = routedText(running, result);

		assertHandoffDelivered(text, running);
		assert.match(text, /The subagent did not produce a result\./);
	});

	void it("routes the handoff with a ping", async () => {
		const ping = { name: "writer-child", message: "Need a decision." };
		const { running, result } = await endedRun(startWriter("background"), { ping });

		const text = routedText(running, result);

		assertHandoffDelivered(text, running);
		assert.match(text, /Need a decision\./);
	});

	void it("returns the handoff of a child that timed out without a report to a wait, and counts it as delivered", async () => {
		const running = await waitableRun(TIMED_OUT_WITHOUT_REPORT);

		const text = await waitedText(running);

		assertHandoffDelivered(text, running);
		assert.match(text, /It produced no output before it stopped\./);
	});

	void it("counts a handoff with changes returned to a wait as delivered, so a later run without changes keeps the branch", async () => {
		const fixture = startWriter("background");
		useFakePi(CHANGE_FILES);
		const first = await launchBackgroundSubagent(params("writer"), launchContext(fixture.repo, fixture.parentSession));
		first.completionPromise = watchBackgroundSubagent(first);

		const text = await waitedText(first);

		assertHandoffDelivered(text, first);
		const delivered = readWorktreeSidecar(first.sessionFile);

		// A later run of a child whose changed handoff was delivered: its sidecar says so.
		useFakePi("exit 0");
		const later = await launchBackground(fixture);
		const { record, recordsFolder } = worktreeOf(later);
		writeWorktreeSidecar(later.sessionFile, {
			lastCaptureCommit: record.snapshotCommit,
			handoffWithChangesDelivered: delivered?.handoffWithChangesDelivered ?? false,
		});
		const result = await watchBackgroundSubagent(later);

		assert.match(routedText(later, result), /No changes/);
		assert.ok(!existsSync(record.worktreePath), "the folder is removed");
		assert.equal(gitLine(fixture.repo, ["rev-parse", record.branch]), record.snapshotCommit, "the branch is kept");
		assert.equal((await readRecord(recordsFolder)).state, "captured", "the records stay with the branch");
	});

	void it("does not count a handoff as delivered before the parent received it", async () => {
		const { running } = await endedRun(startWriter("background"), {});

		assert.equal(readWorktreeSidecar(running.sessionFile)?.handoffWithChangesDelivered, false);
	});
	void it("tells the parent when recording the delivery fails, and keeps the sidecar as it was", async () => {
		const { running, result } = await endedRun(startWriter("background"), {});
		const sessions = dirname(running.sessionFile);
		let text: string;
		chmodSync(sessions, 0o555);

		try {
			text = routedText(running, result);
		} finally {
			chmodSync(sessions, 0o755);
		}

		assert.match(text, /## Worktree handoff/);
		assert.ok(
			text.includes(`Recording the delivery of this handoff in ${getWorktreeSidecarPath(running.sessionFile)} failed`),
			text,
		);
		assert.match(text, /Keep the branch until its changes are integrated/);
		assert.equal(readWorktreeSidecar(running.sessionFile)?.handoffWithChangesDelivered, false);
	});
	void it("returns the handoff of a waited ping, also in the ping's message", async () => {
		const running = await waitableRun({ ping: { name: "writer-child", message: "Need a decision." } });

		const waited = await waitForSubagentForTest({ id: running.id });

		assertHandoffDelivered(textOf(waited), running);
		assert.match(textOf(waited), /Need a decision\./);
		assert.ok(
			Value.Check(Type.Object({ message: Type.String() }), waited.details) &&
				/## Worktree handoff/.test(waited.details.message),
			"the ping details carry the handoff",
		);
	});

	void it("returns the handoff of a waited provider failure without a report", async () => {
		const running = await waitableRun(PROVIDER_ERROR_WITHOUT_REPORT);

		const text = await waitedText(running);

		assertHandoffDelivered(text, running);
		assert.match(text, /The subagent did not produce a result\./);
	});

	void it("returns the handoff of a waited time-limit wrap-up", async () => {
		const running = await waitableRun({ timeoutWrapUp: { kind: "timeout", seconds: 120, threshold: 80 } });

		const text = await waitedText(running);

		assertHandoffDelivered(text, running);
		assert.match(text, /completed its time-limit wrap-up/);
	});

	void it("shows the handoff in the expanded view of a waited result and of a batch", async () => {
		const running = await waitableRun({});

		const waited = await waitForSubagentForTest({ id: running.id });

		const expanded = stripAnsi(
			formatSubagentCompletionLines(waited, { expanded: true, ...RENDER_KEY_HINTS }, theme).join("\n"),
		);

		assert.match(expanded, /## Worktree handoff/);
		assert.match(expanded, /git -C '.*' diff --no-ext-diff/, "the view shows the integration command");
		assert.match(expanded, /Done\./, "the view still shows the child's report");
		const batch = buildBatchToolResult([waited], [], true, "");

		const batchView = stripAnsi(
			formatSubagentBatchLines(batch, undefined, { expanded: true, ...RENDER_KEY_HINTS }, theme).join("\n"),
		);

		assert.match(batchView, /## Worktree handoff/);
	});

	void it("shows the handoff in the rendered ping message", async () => {
		const ping = { name: "writer-child", message: "Need a decision." };
		const { running, result } = await endedRun(startWriter("background"), { ping });
		const parent = recordingParent();
		routeSubagentOutcome({ pi: parent.pi, running, result, formatElapsed: String, updateWidget: () => {} });
		const [sent] = parent.sent;
		assert.ok(sent);
		const recorder = new ExtensionRecorder();
		registerSubagentMessageRenderers(recorder.api, String);

		const message = {
			role: "custom" as const,
			customType: sent.customType,
			content: sent.content,
			display: sent.display,
			details: sent.details,
			timestamp: 1_700_000_000_000,
		};

		const lines = recorder
			.renderCustomMessage("subagent_ping", message, { expanded: true, outputPad: 1, ...RENDER_KEY_HINTS }, theme)
			?.render(400);

		assert.ok(lines, "the ping renderer renders the message");
		const rendered = lines.map(stripAnsi).join("\n");
		assert.match(rendered, /Need a decision\./);
		assert.match(rendered, /## Worktree handoff/);
	});
});
