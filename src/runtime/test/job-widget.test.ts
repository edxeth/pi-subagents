import { join } from "node:path";
import { mock } from "node:test";
import { findJob, startJob, stopAllJobs, stopJob } from "../background-jobs.ts";
import { installJobWidget, jobWidgetLines } from "../job-widget.ts";
import { afterEach, assert, createTestDir, describe, it, waitUntil } from "../../../test/support/index.ts";
import { extensionContext, recordingUi } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";
import { rendererTheme } from "../../../test/support/theme.ts";

/** Long enough for a job's end on a loaded machine. */
const WAIT_MS = 5000;

const plainTheme = { fg: (_tone: string, text: string) => text, bold: (text: string) => text };

function job(id: string, state: "running" | "exited", startedAt: number, command: string) {
	return { id, state, startedAt, command, cwd: "/w", logPath: "/w/" + id + ".log", logCuts: 0 };
}

function sleepJob(cwd: string, command = "sleep 30") {
	return startJob({ command, cwd, logPathFor: (id) => join(cwd, id + ".log"), onEnd: () => {} });
}

void describe("background jobs widget", () => {
	afterEach(async () => {
		await stopAllJobs();
	});

	void it("lists each running job with its id, elapsed time and command, under one header", () => {
		const now = Date.parse("2026-10-30T12:00:00Z");

		const lines = jobWidgetLines(
			plainTheme,
			[
				job("j-0001", "running", now - 130_000, "npm run verify"),
				job("j-0002", "exited", now - 5000, "echo done"),
				job("j-0003", "running", now - 4000, "cargo build --release " + "x".repeat(100)),
			],
			now,
		);

		assert.equal(lines[0], "● Background jobs · 2 running");
		assert.match(lines[1] ?? "", /^ {2}j-0001 {2}2m 10s {2}npm run verify$/);
		assert.match(lines[2] ?? "", /^ {2}j-0003 {2}4s {2}cargo build --release x+…$/);
		assert.ok((lines[2] ?? "").length < 100, "a long command is shortened");
		assert.equal(lines.length, 3, "an ended job is not listed");
		assert.deepEqual(jobWidgetLines(plainTheme, [], now), []);
	});

	void it("shows a running job above the editor and clears the widget once no job runs", async () => {
		const recorder = new ExtensionRecorder();
		const cwd = createTestDir();
		const ui = recordingUi({ theme: rendererTheme() });

		installJobWidget(recorder.api);
		recorder.emit({ type: "session_start", reason: "startup" }, extensionContext({ cwd, hasUI: true, ui }));
		const started = sleepJob(cwd);
		const last = () => ui.widgets.findLast((entry) => entry.key === "background-jobs");

		await waitUntil(() => Array.isArray(last()?.content), "the widget", WAIT_MS);
		const shown = last();
		const lines = shown?.content;

		assert.ok(Array.isArray(lines));
		assert.ok(lines.some((line) => line.includes(started.id) && line.includes("sleep 30")));
		assert.equal(shown?.options?.placement, "aboveEditor");
		stopJob(started.id);
		await waitUntil(() => last()?.content === undefined, "the widget cleared", WAIT_MS);
	});

	void it("never lets a widget that cannot be drawn break a job's start or end: it reports the failure once", async () => {
		const recorder = new ExtensionRecorder();
		const cwd = createTestDir();
		// A TUI whose theme cannot be read: the recording UI throws on theme access without one.
		const ui = recordingUi();
		const reported = mock.method(console, "error", () => {});

		try {
			installJobWidget(recorder.api);
			recorder.emit({ type: "session_start", reason: "startup" }, extensionContext({ cwd, hasUI: true, ui }));
			const started = sleepJob(cwd);
			const later = sleepJob(cwd);

			assert.equal(started.state, "running", "the job started");
			assert.equal(later.state, "running", "a later job starts too");
			stopJob(started.id);
			await waitUntil(() => findJob(started.id)?.state !== "running", "the first job's end", WAIT_MS);
			assert.equal(reported.mock.callCount(), 1);
			assert.match(String(reported.mock.calls[0]?.arguments[0]), /background jobs widget could not be drawn/);
			assert.deepEqual(ui.widgets, []);
		} finally {
			reported.mock.restore();
		}
	});

	void it("clears the widget it showed when a later draw fails, and reports that failure once", async () => {
		const recorder = new ExtensionRecorder();
		const cwd = createTestDir();
		const ui = recordingUi({ theme: rendererTheme() });
		const reported = mock.method(console, "error", () => {});
		const last = () => ui.widgets.findLast((entry) => entry.key === "background-jobs");

		try {
			installJobWidget(recorder.api);
			recorder.emit({ type: "session_start", reason: "startup" }, extensionContext({ cwd, hasUI: true, ui }));
			const first = sleepJob(cwd);

			await waitUntil(() => Array.isArray(last()?.content), "the first job shown", WAIT_MS);
			// The theme becomes unreadable: the next draw fails.
			Object.defineProperty(ui, "theme", {
				configurable: true,
				get: () => {
					throw new Error("theme unavailable");
				},
			});
			const second = sleepJob(cwd);

			stopJob(first.id);
			stopJob(second.id);
			await waitUntil(
				() => findJob(first.id)?.state !== "running" && findJob(second.id)?.state !== "running",
				"both jobs' ends",
				WAIT_MS,
			);
			assert.equal(reported.mock.callCount(), 1);
			assert.equal(last()?.content, undefined, "no widget says a job runs");
		} finally {
			reported.mock.restore();
		}
	});

	void it("shows nothing in a session without a UI", async () => {
		const recorder = new ExtensionRecorder();
		const cwd = createTestDir();
		const ui = recordingUi({ theme: rendererTheme() });

		installJobWidget(recorder.api);
		recorder.emit({ type: "session_start", reason: "startup" }, extensionContext({ cwd, hasUI: false, ui }));
		sleepJob(cwd);
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.deepEqual(ui.widgets, []);
	});
});
