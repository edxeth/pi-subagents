import type { RunningSubagent } from "../types.ts";

class RunningWorkMap extends Map<string, RunningSubagent> {
	private changed: () => void;
	private abortSubscriptions = new Map<string, () => void>();
	constructor(changed: () => void) {
		super();
		this.changed = changed;
	}
	watchCancellation(id: string, running: RunningSubagent) {
		if (this.get(id) !== running) return;
		this.abortSubscriptions.get(id)?.();
		this.abortSubscriptions.delete(id);
		const signal = running.abortController?.signal;

		if (signal && !signal.aborted) {
			const aborted = () => this.changed();
			signal.addEventListener("abort", aborted, { once: true });
			this.abortSubscriptions.set(id, () => signal.removeEventListener("abort", aborted));
		}
	}
	override set(id: string, running: RunningSubagent) {
		super.set(id, running);
		this.watchCancellation(id, running);
		this.changed();

		return this;
	}
	override delete(id: string) {
		this.abortSubscriptions.get(id)?.();
		this.abortSubscriptions.delete(id);
		const removed = super.delete(id);

		if (removed) this.changed();

		return removed;
	}
	override clear() {
		for (const unsubscribe of this.abortSubscriptions.values()) unsubscribe();
		this.abortSubscriptions.clear();
		super.clear();
		this.changed();
	}
}

interface OutstandingWorkSlot {
	readonly running: RunningWorkMap;
	readonly runningListeners: Set<() => void>;
}

declare global {
	// WARNING: bump the V<n> suffix of a globalThis slot whenever its stored structure changes; /reload adopts the old value.
	var piSubagentsOutstandingWorkV2: OutstandingWorkSlot | undefined;
	// WARNING: a release before V2 kept the same two fields on an object with methods; a /reload into this version takes its running children over.
	var piSubagentsOutstandingWorkV1: OutstandingWorkSlot | undefined;
}

function createOutstandingWork() {
	const runningListeners = new Set<() => void>();

	const running = new RunningWorkMap(() => {
		for (const listener of runningListeners) listener();
	});

	return { running, runningListeners } satisfies OutstandingWorkSlot;
}

// WARNING: after /reload this may be an older evaluation's value: add behavior as functions over it, not as members.
export const outstandingWork = (globalThis.piSubagentsOutstandingWorkV2 ??=
	globalThis.piSubagentsOutstandingWorkV1 ?? createOutstandingWork());

export function subscribeRunning(listener: () => void) {
	outstandingWork.runningListeners.add(listener);

	return () => {
		outstandingWork.runningListeners.delete(listener);
	};
}

// WARNING: a launch attaches its abort controller after the run is registered; without this call that abort notifies nobody.
export function watchCancellation(running: RunningSubagent) {
	outstandingWork.running.watchCancellation(running.id, running);
}

export function isAsyncRun(running: Pick<RunningSubagent, "async" | "blocking">) {
	return running.async !== false && !running.blocking;
}

// WARNING: false while a wait owns the result, and after a parent exit let the run go: its end then sends the parent no message.
export function steersReport(running: Pick<RunningSubagent, "allowSteerDelivery">) {
	return running.allowSteerDelivery !== false;
}

export function isVerifiedRun(running: Pick<RunningSubagent, "verifiedRunDir">) {
	return running.verifiedRunDir !== undefined;
}

export function directChildren() {
	return [...outstandingWork.running.values()].filter((child) => !isVerifiedRun(child));
}

// WARNING: a verified run this session may not cancel belongs to another session: it is shown here and is never this session's work.
function countOwnWork(counts: (running: RunningSubagent) => boolean) {
	let count = 0;

	for (const running of outstandingWork.running.values()) {
		if (!running.verifiedRunCancelDenied && counts(running)) count++;
	}

	return count;
}

export function outstandingWorkCount() {
	return countOwnWork(() => true);
}

export function backgroundWorkCount() {
	return countOwnWork((running) => running.mode === "background" && !running.hostedTerminal);
}

export function reportingWorkCount() {
	return countOwnWork((running) => !isVerifiedRun(running) && steersReport(running));
}

export function delegatedWorkCount() {
	return countOwnWork(
		(running) =>
			isAsyncRun(running) &&
			running.deliveryState === "detached" &&
			steersReport(running) &&
			!running.abortController?.signal.aborted &&
			!running.timeoutExpiry,
	);
}
