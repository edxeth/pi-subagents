import {
	type ChildRunningTool,
	type ChildStateSnapshot,
	readChildStateSidecar,
} from "../../child-state/child-state-sidecar.ts";
import { currentChildState } from "../../observe/child-state-health.ts";
import { isPidAlive } from "../../process/pid-liveness.ts";
import { cutChars } from "../../text/cut-text.ts";
import { formatElapsedSince } from "../../text/elapsed-format.ts";
import { untrustedText } from "../../text/plain-text.ts";
import type { RunningSubagent } from "../../types.ts";
import { recordedCallText } from "../recorded-call-text.ts";

const NAMED_ITEMS = 3;

const COMMAND_CHARS = 200;

export function innermostCalls(running: readonly ChildRunningTool[]) {
	return running
		.filter((call) => !running.some((other) => other.parentId === call.id))
		.toSorted((a, b) => a.startedAt - b.startedAt);
}

function firstLine(text: string) {
	const lines = untrustedText(text)
		.split("\n")
		.filter((line) => line.trim() !== "");

	const line = cutChars(lines[0]?.trim() ?? "", COMMAND_CHARS);

	return lines.length > 1 ? `${line} …` : line;
}

function named(items: readonly string[]) {
	const more = items.length - NAMED_ITEMS;

	return [...items.slice(0, NAMED_ITEMS), ...(more > 0 ? [`${more} more`] : [])].join("; ");
}

function describeWork(state: ChildStateSnapshot, now: number) {
	const calls = innermostCalls(state.runningTools);

	if (calls.length > 0) {
		return named(
			calls.map(
				(call) =>
					`${untrustedText(call.name)} \`${firstLine(recordedCallText(call.args).text)}\` (for ${formatElapsedSince(call.startedAt, now)})`,
			),
		);
	}

	if (state.state === "waiting-model" || state.state === "streaming") {
		return `a request to its model (for ${formatElapsedSince(state.since, now)})`;
	}

	const jobs = (state.jobs ?? []).filter((job) => job.state === "running");

	if (jobs.length === 0) return undefined;

	return named(
		jobs.map((job) => `background job \`${firstLine(job.command)}\` (for ${formatElapsedSince(job.startedAt, now)})`),
	);
}

// WARNING: read it before the stop signal goes out: the child's shutdown empties the state file.
export function describeRunningWork(running: RunningSubagent, now: number) {
	const state = currentChildState(running, readChildStateSidecar(running.sessionFile), { isProcessAlive: isPidAlive });

	return state && describeWork(state, now);
}
