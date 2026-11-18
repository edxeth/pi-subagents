import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert } from "./node.ts";
import { extensionContext, recordingUi } from "./extension-context.ts";
import { ExtensionRecorder } from "./extension-recorder.ts";
import { createTestDir } from "./fixture-kit.ts";
import {
	clearPublishedRunningSubagentCountForTest,
	resetSubagentStateForTest,
	subagentDoneExtension,
} from "./project.ts";

/** The real auto-exit child extension with short provider-recovery windows, a recording UI and counted shutdowns. */
export function loadRecoveryChild(options: { interactive?: boolean } = {}) {
	const statusUpdates: Array<{ key: string; text: string | undefined }> = [];
	const shutdowns = { count: 0 };
	let stale = false;
	const dir = createTestDir();
	const sessionFile = join(dir, "child.jsonl");
	writeFileSync(sessionFile, "");

	process.env.PI_SUBAGENT_SESSION = sessionFile;
	process.env.PI_SUBAGENT_AUTO_EXIT = "1";

	if (options.interactive ?? true) process.env.PI_SUBAGENT_SURFACE = "fake-pane";
	else delete process.env.PI_SUBAGENT_SURFACE;
	process.env.PI_SUBAGENT_PROVIDER_RECOVERY_DELAYS_MS = "10,20,30";

	const recorder = new ExtensionRecorder();
	subagentDoneExtension(recorder.api);

	const ctx = extensionContext({
		isIdle: () => {
			if (stale) throw new Error("stale context");

			return true;
		},
		ui: recordingUi({
			setStatus: (key, text) => {
				if (stale) throw new Error("stale context");
				statusUpdates.push({ key, text });
			},

			notify: () => {},
		}),
		shutdown: () => {
			shutdowns.count += 1;
		},
	});

	return {
		recorder,
		emit: recorder.emit.bind(recorder),
		get sentMessages() {
			return recorder.sentUserMessages.map((message) => (Array.isArray(message.content) ? "" : message.content));
		},
		get sentMessageOptions() {
			return recorder.sentUserMessages.map((message) => message.options);
		},
		statusUpdates,
		commands: recorder.commands,
		sessionFile,
		ctx,
		dir,
		get shutdowns() {
			return shutdowns.count;
		},
		makeContextStale() {
			stale = true;
		},
	};
}

export type RecoveryChild = ReturnType<typeof loadRecoveryChild>;

export function cleanupRecoveryChild(dir: string) {
	clearPublishedRunningSubagentCountForTest();
	resetSubagentStateForTest();
	delete process.env.PI_SUBAGENT_SESSION;
	delete process.env.PI_SUBAGENT_AUTO_EXIT;
	delete process.env.PI_SUBAGENT_SURFACE;
	delete process.env.PI_SUBAGENT_PROVIDER_RECOVERY_DELAYS_MS;
	rmSync(dir, { recursive: true, force: true });
}

export function readExit(h: RecoveryChild) {
	return JSON.parse(readFileSync(`${h.sessionFile}.exit`, "utf8"));
}

export function assertNoExit(h: RecoveryChild) {
	assert.throws(() => readFileSync(`${h.sessionFile}.exit`, "utf8"));
}
