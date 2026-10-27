import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { claimLetter, deleteClaimedLetter, listPendingLetters, writeReceipt } from "../session/inbox.ts";

/**
 * The intake of an `llm-as-a-verifier` attempt (ADR 0006, "Delivery by
 * receiver state"): an attempt has no inbox and refuses letters at intake, so
 * attempts stay independent. The parent's `subagent_message` refuses an
 * attempt before writing; this answers any other writer. Each letter that
 * appears in the attempt's inbox path is claimed, deleted unread and answered
 * with a "dropped" receipt naming the rule; the attempt's model never sees it.
 *
 * It creates no inbox and watches no folder: a poll checks the path, so a
 * letter's writer creates the folder. In the child extension graph, so the
 * poll timer is `unref()`'d and cleared at `session_shutdown`: a live handle
 * would keep a `pi -p` attempt, and its parent, waiting forever.
 */

/** The reason a dropped receipt names. */
const VERIFIER_ATTEMPT_REFUSAL = "verifier attempts receive no messages";

/** As often as the message receiver's backstop poll, so a sender gets its receipt within its 2 s wait. */
const ATTEMPT_POLL_INTERVAL_MS = 1000;

/** Refuse every letter written to `inbox`, the inbox path of this attempt's session. */
export function installAttemptIntakeRefusal(
	pi: ExtensionAPI,
	inbox: string,
	options: { pollIntervalMs?: number } = {},
): void {
	let poll: ReturnType<typeof setInterval> | undefined;

	function refuseAll(): void {
		for (const name of listPendingLetters(inbox)) {
			const claimed = claimLetter(inbox, name);

			if (!claimed) continue;
			deleteClaimedLetter(claimed.path);
			writeReceipt(inbox, { id: claimed.id, verdict: "dropped", detail: VERIFIER_ATTEMPT_REFUSAL });
		}
	}

	function stop(): void {
		clearInterval(poll);
		poll = undefined;
	}

	pi.on("session_start", () => {
		stop();
		poll = setInterval(() => {
			// A timer callback has no caller to throw to; an uncaught error would end the attempt.
			try {
				refuseAll();
			} catch (error) {
				console.error(`pi-subagents: refusing letters in the attempt inbox ${inbox} failed: ${String(error)}`);
			}
		}, options.pollIntervalMs ?? ATTEMPT_POLL_INTERVAL_MS);
		poll.unref();
	});

	pi.on("session_shutdown", stop);
}
