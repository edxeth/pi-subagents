import type { CustomMessageEntryDraft, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { runningJobCount, subscribeJobs } from "../jobs/background-jobs.ts";
import { outstandingWork } from "./outstanding-work.ts";

export const DISABLE_DURABLE_TURN_ENV = "PI_SUBAGENT_DISABLE_DURABLE_TURN";

interface DurableTurnSlot {
	wakes: Set<() => void>;
	holdStarts: Set<() => void>;
	entries?: CustomMessageEntryDraft[];
}

declare global {
	var piSubagentsDurableTurnV2: DurableTurnSlot | undefined;
}

const slot = (globalThis.piSubagentsDurableTurnV2 ??= { wakes: new Set(), holdStarts: new Set() });

export function durableTurnEnabled(mode: string, env: NodeJS.ProcessEnv = process.env) {
	return (mode === "print" || mode === "json") && env[DISABLE_DURABLE_TURN_ENV] !== "1";
}

function reportingChildren() {
	let count = 0;

	for (const running of outstandingWork.running.values()) {
		if (running.verifiedRunCancelDenied || running.verifiedRunDir) continue;

		if (running.allowSteerDelivery !== false) count++;
	}

	return count;
}

export function reportingWork() {
	return reportingChildren() + runningJobCount();
}

export function subscribeReportingWork(listener: () => void) {
	const unsubscribeChildren = outstandingWork.subscribeRunning(listener);
	const unsubscribeJobs = subscribeJobs(listener);

	return () => {
		unsubscribeChildren();
		unsubscribeJobs();
	};
}

export function durableTurnHolding() {
	return slot.wakes.size > 0;
}

// WARNING: a held run takes entries only through continueHeldRun; work left for the settle must look again at the hold start.
export function onDurableHoldStart(listener: () => void) {
	slot.holdStarts.add(listener);

	return () => {
		slot.holdStarts.delete(listener);
	};
}

export function wakeDurableTurn() {
	for (const wake of slot.wakes) wake();
}

export function continueHeldRun(entries: CustomMessageEntryDraft[]) {
	(slot.entries ??= []).push(...entries);
	wakeDurableTurn();
}

function holdWhileChildrenReport() {
	if (reportingWork() === 0) return Promise.resolve();

	return new Promise<void>((resolve) => {
		const end = () => {
			unsubscribe();
			slot.wakes.delete(end);
			resolve();
		};

		const unsubscribe = subscribeReportingWork(() => {
			if (reportingWork() === 0) end();
		});

		slot.wakes.add(end);

		for (const listener of slot.holdStarts) listener();
	});
}

export function installDurableTurn(pi: ExtensionAPI) {
	pi.on("agent_before_settle", async (event, ctx) => {
		if (event.outcome !== "completed" || !durableTurnEnabled(ctx.mode) || reportingWork() === 0) return undefined;

		if (event.continue) return undefined;
		await holdWhileChildrenReport();
		const entries = slot.entries?.splice(0) ?? [];

		if (entries.length > 0) {
			return { entries: [...event.entries, ...entries], continue: event.outcome === "completed" || event.continue };
		}

		return undefined;
	});

	pi.on("session_shutdown", () => wakeDurableTurn());
}
