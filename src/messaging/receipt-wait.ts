const RECEIPT_POLL_MS = 50;

// WARNING: the kind description of subagent_message (src/messaging/tool/subagent-message.ts) names this wait to the model.
export const ACK_WAIT_MS = 10_000;

export interface ReceiptWait {
	timeoutMs?: number;
	signal?: AbortSignal;
}

function delay(ms: number, signal: AbortSignal | undefined) {
	return new Promise<void>((resolve) => {
		// WARNING: not unref'd: the tool call awaits it, and it ends within the wait's deadline.
		const timer = setTimeout(done, ms);

		function done() {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		}

		signal?.addEventListener("abort", done, { once: true });
	});
}

// WARNING: reads at least once, also with no time left or an aborted signal: a receipt that is already there always counts.
export async function pollReceipt<Found>(
	read: () => Found | undefined,
	timeoutMs: number,
	signal: AbortSignal | undefined,
) {
	const deadline = Date.now() + timeoutMs;

	for (;;) {
		const found = read();

		if (found !== undefined || signal?.aborted || Date.now() >= deadline) return found;
		// oxlint-disable-next-line no-await-in-loop -- Polling: each read follows the previous delay.
		await delay(RECEIPT_POLL_MS, signal);
	}
}
