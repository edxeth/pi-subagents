import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { MessageRule } from "../agents/message-rule-syntax.ts";
import { type ClaimedLetter, type Letter, readClaimedLetter } from "../session/inbox.ts";
import type { IncomingMessage } from "./claimed-letter-recovery.ts";
import { intakeRefusal } from "./letter-intake-rules.ts";
import { type KnownSender, type SenderLookup, unknownSenderRefusal } from "./letter-sender-identity.ts";
import { renderMessageEnvelope, SUBAGENT_MESSAGE_CUSTOM_TYPE } from "./message-envelope.ts";
import { replyStanding } from "./reply-standing.ts";

/**
 * The message a claimed letter becomes, or why intake drops it (ADR 0006,
 * "Envelope the receiver reads"): the sender as the receiver knows it, the
 * envelope the receiver writes around the body, then the receiver's
 * `message-from` rule, the question and `reply_to` placement and the sizes
 * (`letter-intake-rules.ts`). The receiver builds it when it claims a letter
 * and when it shows a claimed letter again after a crash
 * (`message-receiver.ts`).
 *
 * Typebox-free: it runs in the child extension graph.
 */

/** A claimed letter rebuilt for showing, or the reason intake drops it. */
export type IncomingLetter =
	| { message: IncomingMessage; content: string; letter: Letter; sender: KnownSender }
	| { refusal: string };

export function incomingLetter(
	claimed: ClaimedLetter,
	ctx: Pick<ExtensionContext, "cwd" | "sessionManager">,
	senders: SenderLookup,
	messageFrom: MessageRule,
): IncomingLetter {
	const letter = readClaimedLetter(claimed);

	if (!letter) return { refusal: "the letter could not be read" };
	const sender = senders(letter);

	if (!sender) return { refusal: unknownSenderRefusal(messageFrom) };
	const standing = replyStanding(letter, sender.relation, ctx.sessionManager.getEntries());
	const content = renderMessageEnvelope({ ...letter, from: sender.shownAs }, ctx.cwd, sender, standing);
	const refusal = intakeRefusal(letter, sender, content, messageFrom);

	if (refusal) return { refusal };

	return {
		message: {
			customType: SUBAGENT_MESSAGE_CUSTOM_TYPE,
			content,
			display: true,
			details: {
				letterId: letter.id,
				kind: letter.kind,
				relation: sender.relation,
				from: { name: sender.shownAs.name, agent: sender.shownAs.agent },
				replyTo: letter.replyTo,
			},
		},
		content,
		letter,
		sender,
	};
}
