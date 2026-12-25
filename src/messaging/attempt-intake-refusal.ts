import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { claimLetter, listPendingLetters, settleClaimedLetter } from "./inbox.ts";
import { INBOX_POLL_INTERVAL_MS } from "./inbox-watch.ts";

const VERIFIER_ATTEMPT_REFUSAL = "verifier attempts receive no messages";

export function installAttemptIntakeRefusal(
	pi: ExtensionAPI,
	inbox: string,
	options: { pollIntervalMs?: number } = {},
) {
	let poll: ReturnType<typeof setInterval> | undefined;

	function refuseAll() {
		for (const name of listPendingLetters(inbox)) {
			const claimed = claimLetter(inbox, name);

			if (claimed) settleClaimedLetter(inbox, claimed, "dropped", VERIFIER_ATTEMPT_REFUSAL);
		}
	}

	function stop() {
		clearInterval(poll);
		poll = undefined;
	}

	// WARNING: polls instead of watching the folder: an attempt never creates its inbox, so there may be nothing to watch.
	pi.on("session_start", () => {
		stop();
		poll = setInterval(() => {
			try {
				refuseAll();
			} catch (error) {
				console.error(`pi-subagents: refusing letters in the attempt inbox ${inbox} failed: ${String(error)}`);
			}
		}, options.pollIntervalMs ?? INBOX_POLL_INTERVAL_MS);
		poll.unref();
	});

	pi.on("session_shutdown", stop);
}
