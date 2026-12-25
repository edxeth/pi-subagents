import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installAnswerHold } from "../messaging/questions/answer-hold.ts";
import type { AnswerWaits } from "../messaging/questions/answer-wait.ts";
import { endAnswerWait, openQuestion } from "../messaging/questions/open-question.ts";
import { stopInboxDelivery } from "../messaging/receiver-delivery-state.ts";

const ANSWER_WAIT_ENDED_TYPE = "pi-subagent-answer-wait-ended";

// WARNING: an interactive child without auto-exit waits for the answer like an auto-exit one (footer, declared wait, parent presence), but its pane stays open: at the deadline or when the parent is gone only the wait ends, and no outcome is written, because the parent's watcher closes the pane on any exit record. The question stays open; it is the outcome when the session ends (question-outcome.ts).
export function installAttendedAnswerHold(pi: ExtensionAPI, waits: AnswerWaits) {
	const answerHold = installAnswerHold(pi, {
		waits,
		isInteractive: true,
		onUnanswered: (_ctx, end) => {
			const open = openQuestion();

			if (!open || end === "withdrawn") return;
			endAnswerWait(open.id, end);

			if (end === "escape") {
				stopInboxDelivery();

				return;
			}

			const cause =
				end === "deadline"
					? "No answer to your question came by the reply deadline."
					: "Your parent has no running process, so no answer can come now.";

			pi.sendMessage(
				{
					customType: ANSWER_WAIT_ENDED_TYPE,
					content: `${cause} Your question ${open.id} stays open: an answer that still arrives starts your next turn. This session stays open; when it ends with the question open, the question is its outcome, "needs input", unless a time limit ends it.`,
					display: true,
				},
				{ triggerTurn: false },
			);
		},
	});

	pi.on("agent_settled", (event, ctx) => {
		const open = openQuestion();

		if (event.aborted || !open || open.waitEnded !== undefined || ctx.hasPendingMessages()) return;
		answerHold.holdAtEnd(ctx);
	});
}
