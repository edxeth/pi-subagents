import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { MessageRule } from "../agents/message-rule-syntax.ts";
import { type ClaimedLetter, type Letter, readClaimedLetter } from "../session/inbox.ts";
import type { IncomingMessage } from "./claimed-letter-recovery.ts";
import { intakeRefusal } from "./letter-intake-rules.ts";
import { type KnownSender, type SenderLookup, unknownSenderRefusal } from "./letter-sender-identity.ts";
import { renderMessageEnvelope, SUBAGENT_MESSAGE_CUSTOM_TYPE } from "./message-envelope.ts";
import { replyStanding } from "./reply-standing.ts";

type IncomingLetter =
	| { message: IncomingMessage; content: string; letter: Letter; sender: KnownSender }
	| { refusal: string };

export const UNREADABLE_LETTER = "the letter could not be read";

export function incomingLetter(
	claimed: ClaimedLetter,
	ctx: Pick<ExtensionContext, "cwd" | "sessionManager">,
	senders: SenderLookup,
	messageFrom: MessageRule,
) {
	const letter = readClaimedLetter(claimed);

	if (!letter) return refused(UNREADABLE_LETTER);
	const sender = senders(letter);

	if (!sender) return refused(unknownSenderRefusal(messageFrom));
	const standing = replyStanding(letter, sender.relation, ctx.sessionManager.getEntries());
	const content = renderMessageEnvelope({ ...letter, from: sender.shownAs }, ctx.cwd, sender, standing);
	const refusal = intakeRefusal(letter, sender, content, messageFrom);

	if (refusal) return refused(refusal);

	const shown: IncomingLetter = {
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

	return shown;
}

function refused(refusal: string) {
	const dropped: IncomingLetter = { refusal };

	return dropped;
}
