import type { RunningSubagent } from "../types.ts";

/** Runtime-owned delegated work: the owned children still executing. A delivered
 * report or ping is context for the parent, not work: it never holds the count,
 * so a queued or unread report cannot pin the delegated-work status or badge
 * after the child's process is gone. */
class OutstandingWork {
	private listener?: () => void;
	private runningListeners = new Set<() => void>();
	/** Registry changes, including resume/adoption, cancellation and clear, share one notification boundary. */
	readonly running = new RunningWorkMap(() => {
		this.listener?.();

		for (const listener of this.runningListeners) listener();
	});

	/** Subscribe for the lifetime of the owning session. */
	subscribe(listener: () => void): () => void {
		this.listener = listener;

		return () => {
			if (this.listener === listener) this.listener = undefined;
		};
	}

	/** Observe running work without replacing the reporter. */
	subscribeRunning(listener: () => void): () => void {
		this.runningListeners.add(listener);

		return () => {
			this.runningListeners.delete(listener);
		};
	}

	/** Launch tools attach their watcher after publishing the child; observe that new controller too. */
	watchCancellation(running: RunningSubagent): void {
		this.running.watchCancellation(running.id, running);
	}

	/** Owned async work only; reports, awaited children and foreign observers cannot warm a cache. */
	get delegatedRunningCount(): number {
		let count = 0;

		for (const running of this.running.values()) {
			if (running.verifiedRunCancelDenied || running.blocking || running.async === false) continue;

			if (running.deliveryState !== "detached" || running.allowSteerDelivery === false) continue;

			if (running.abortController?.signal.aborted || running.timeoutExpiry) continue;
			count++;
		}

		return count;
	}

	/** Running owned children; delivered reports and foreign verified-run observers own no work. */
	get count(): number {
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
	watchCancellation(id: string, running: RunningSubagent): void {
		// A late launch callback cannot attach to a removed or resumed generation.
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
	override set(id: string, running: RunningSubagent): this {
		super.set(id, running);
		this.watchCancellation(id, running);
		this.changed();

		return this;
	}
	override delete(id: string): boolean {
		this.abortSubscriptions.get(id)?.();
		this.abortSubscriptions.delete(id);
		const removed = super.delete(id);

		if (removed) this.changed();

		return removed;
	}
	override clear(): void {
		for (const unsubscribe of this.abortSubscriptions.values()) unsubscribe();
		this.abortSubscriptions.clear();
		super.clear();
		this.changed();
	}
}

/** The same module-owned registry is shared by every launch, watcher and resume path. */
export const outstandingWork = new OutstandingWork();
