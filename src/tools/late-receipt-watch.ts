import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { openQuestion } from "../runtime/open-question.ts";
import type { LateReceiptCheck } from "./child-question.ts";

/**
 * The late receipt of a child's question that went out queued (no receipt
 * within the send's wait, for example while the parent compacts): this watch
 * reads it while the question stays queued, whatever the child does then,
 * so a later drop or decline decides the question as it would have at the
 * send (`createLateReceiptCheck` in `child-question.ts`). The child may be in
 * `subagent_wait_answer`, still working, or an interactive pane held open
 * for the answer (`answer-hold.ts`); each ends through the open question's
 * listeners.
 *
 * It starts when a question goes out queued, with that call's context, and
 * again at the `session_start` of the runtime after a `/reload` while the
 * question is still queued. It stops once no queued question is open and at
 * `session_shutdown`. The interval is `unref()`'d: Pi's print mode returns
 * without `process.exit`, and a live handle would keep a `pi -p` child alive.
 *
 * Typebox-free: it runs in the child extension graph.
 */

/** How often the watch reads the receipt file; a receipt is a small local file. */
const LATE_RECEIPT_POLL_MS = 250;

export interface LateReceiptWatch {
	/** A question went out queued: read its late receipt, with `ctx` for the outcome it may record. */
	watch(ctx: ExtensionContext): void;
}

export function installLateReceiptWatch(pi: ExtensionAPI, check: LateReceiptCheck): LateReceiptWatch {
	let timer: ReturnType<typeof setInterval> | undefined;
	let current: ExtensionContext | undefined;
	let checking = false;

	function stop() {
		clearInterval(timer);
		timer = undefined;
		current = undefined;
	}

	async function read() {
		if (checking) return;

		if (!current || !openQuestion()?.queuedAt) {
			stop();

			return;
		}

		checking = true;

		try {
			await check(current);
		} catch (error) {
			// An unreadable receipt leaves the question open, as it does at the send; the reply deadline still ends it.
			console.error(
				`pi-subagents: reading the late receipt of question ${openQuestion()?.id ?? "?"} failed: ${String(error)}`,
			);
			stop();
		} finally {
			checking = false;
		}
	}

	function watch(ctx: ExtensionContext) {
		current = ctx;

		if (timer) return;
		timer = setInterval(() => void read(), LATE_RECEIPT_POLL_MS);
		timer.unref();
	}

	pi.on("session_start", (_event, ctx) => {
		if (openQuestion()?.queuedAt) watch(ctx);
	});

	pi.on("session_shutdown", () => stop());

	return { watch };
}
