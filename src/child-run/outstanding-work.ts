import type { RunningSubagent } from "../types.ts";

class OutstandingWork {
	private listener?: () => void;
	private runningListeners = new Set<() => void>();
	readonly running = new RunningWorkMap(() => {
		this.listener?.();

		for (const listener of this.runningListeners) listener();
	});

	subscribe(listener: () => void) {
		this.listener = listener;

		return () => {
			if (this.listener === listener) this.listener = undefined;
		};
	}

	subscribeRunning(listener: () => void) {
		this.runningListeners.add(listener);

		return () => {
			this.runningListeners.delete(listener);
		};
	}

	watchCancellation(running: RunningSubagent) {
		this.running.watchCancellation(running.id, running);
	}

	get delegatedRunningCount() {
		let count = 0;

		for (const running of this.running.values()) {
			if (running.verifiedRunCancelDenied || running.blocking || running.async === false) continue;

			if (running.deliveryState !== "detached" || running.allowSteerDelivery === false) continue;

			if (running.abortController?.signal.aborted || running.timeoutExpiry) continue;
			count++;
		}

		return count;
	}

	get count() {
		let count = 0;

		for (const running of this.running.values()) {
			if (!running.verifiedRunCancelDenied) count++;
		}

		return count;
	}
}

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

declare global {
	// WARNING: bump the V<n> suffix of a globalThis slot whenever its stored structure changes; /reload adopts the old value.
	var piSubagentsOutstandingWorkV1: OutstandingWork | undefined;
}

// WARNING: after /reload the registry may be an older evaluation's object; add behavior as functions over it, not as class members.
export function backgroundWorkCount(work: { running: ReadonlyMap<string, RunningSubagent> } = outstandingWork) {
	let count = 0;

	for (const running of work.running.values()) {
		if (!running.verifiedRunCancelDenied && running.mode === "background" && !running.hostedTerminal) count++;
	}

	return count;
}

export const outstandingWork = (globalThis.piSubagentsOutstandingWorkV1 ??= new OutstandingWork());
