import type { ExtensionRecorder } from "./extension-recorder.ts";
import {
	type ChildAlertDetails,
	type IdleAlertOptions,
	takeDueAttentionAlerts,
	tickIdleClocks,
} from "../../src/alerts/child-alerts.ts";
import type { IdleAlertSetting } from "../../src/alerts/idle-alerts.ts";
import {
	type ChildRunningTool,
	type ChildStateSnapshot,
	writeChildStateSidecar,
} from "../../src/child-state/child-state-sidecar.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { createTestDir, join } from "./index.ts";
import { childStateFixture } from "./observation-sessions.ts";
import { setRunningSubagent } from "./running-subagents.ts";

export const ALIVE = { isProcessAlive: () => true };

export const T0 = 1_800_000_000_000;

export const SECOND = 1000;

export const MINUTE = 60 * SECOND;

export const POLL_MS = 2000;

const TEN_MINUTES: IdleAlertSetting = { kind: "seconds", seconds: 600 };

export type Sent = Pick<ExtensionRecorder["sentMessages"][number], "message"> & { options?: unknown };

let childNumber = 0;

export function runningChild(overrides: Partial<RunningSubagent> = {}) {
	childNumber += 1;

	const running: RunningSubagent = {
		id: `i${childNumber}`,
		name: `builder-${childNumber}`,
		task: "Build the project",
		agent: "worker",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		startTime: T0 - MINUTE,
		sessionFile: join(createTestDir(), `child-${childNumber}.jsonl`),
		...overrides,
	};

	setRunningSubagent(running);

	return running;
}

export function bashCall(overrides: Partial<ChildRunningTool> = {}) {
	return {
		id: "call-1",
		name: "bash",
		args: '{"command":"./scripts/watch-osd.sh --follow"}',
		startedAt: T0,
		...overrides,
	} satisfies ChildRunningTool;
}

export function writeState(child: RunningSubagent, overrides: Partial<ChildStateSnapshot> = {}) {
	writeChildStateSidecar(child.sessionFile, childStateFixture({ updatedAt: T0, lastActivityAt: T0, ...overrides }));
}

type StateAlertDetails = Extract<ChildAlertDetails, { generation: string }>;

function isAlertDetails(value: unknown): value is StateAlertDetails {
	return value instanceof Object && "reason" in value && "generation" in value;
}

export function detailsOf(sent: Sent) {
	const details = sent.message.details;

	if (!isAlertDetails(details)) throw new Error(`not an alert: ${JSON.stringify(details)}`);

	return details;
}

export function callDetailsOf(sent: Sent) {
	const details = detailsOf(sent);

	if (details.reason === "parked") throw new Error("a parked alert names no call");

	return details;
}

export function textOf(sent: Sent) {
	const content = sent.message.content;

	return Array.isArray(content) ? content.map((part) => ("text" in part ? part.text : "")).join("") : content;
}

export function idleOnly(sent: Sent[]) {
	return sent.filter((each) => isAlertDetails(each.message.details) && each.message.details.reason === "idle");
}

export function options(now: number, overrides: Partial<IdleAlertOptions> = {}) {
	return { setting: TEN_MINUTES, canMessage: true, now, ...overrides } satisfies IdleAlertOptions;
}

export function pollsFrom(fromMs: number, toMs: number, overrides: Partial<IdleAlertOptions> = {}, stepMs = POLL_MS) {
	const taken: Sent[] = [];

	for (let now = fromMs; now <= toMs; now += stepMs) {
		tickIdleClocks(ALIVE, now);

		for (const message of takeDueAttentionAlerts(ALIVE, options(now, overrides))) {
			taken.push({ message });
		}
	}

	return taken;
}

export type { IdleAlertOptions };
