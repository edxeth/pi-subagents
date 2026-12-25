import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatMessageRule, type MessageRule } from "../agents/message-rule-syntax.ts";
import { isLetterId } from "../session/inbox-names.ts";
import { type ClaimedLetter, type Letter, readClaimedLetter } from "./inbox.ts";
import { KIND_DIRECTIONS } from "./kind-direction.ts";
import type { KnownSender, SenderLookup } from "./letter-sender-identity.ts";
import { type IncomingMessage, renderMessageEnvelope, SUBAGENT_MESSAGE_CUSTOM_TYPE } from "./message-envelope.ts";
import { ruleMatches } from "./message-rules.ts";
import { replyStanding } from "./questions/reply-standing.ts";

type IncomingLetter = { message: IncomingMessage; letter: Letter; sender: KnownSender } | { refusal: string };

export const UNREADABLE_LETTER = "the letter could not be read";

// WARNING: a child of an older version drops a kind it does not know as unreadable; the receipt names no other cause.
export function olderChildHint(dropReason: string | undefined, kind: Letter["kind"], instead: string) {
	return dropReason === UNREADABLE_LETTER
		? ` The child may run an older pi-subagents that does not know kind ${kind}: send kind ${instead} instead.`
		: "";
}

function unknownSenderRefusal(messageFrom: MessageRule) {
	return `the sender is neither this agent's parent nor one of its children, and its message-from rule (${formatMessageRule(messageFrom)}) does not allow it`;
}

export function intakeRefusal(letter: Letter, sender: KnownSender, messageFrom: MessageRule) {
	if (!ruleMatches(messageFrom, sender.facts)) {
		const who = sender.relation === "other" ? "this member of its tree" : `its ${sender.relation}`;

		return `its message-from rule (${formatMessageRule(messageFrom)}) does not allow ${who}`;
	}

	const direction = KIND_DIRECTIONS.get(letter.kind);

	if (direction && sender.relation !== direction.from) return direction.rule;

	if (letter.replyTo !== undefined && !isLetterId(letter.replyTo)) {
		return "its reply_to is not a message id (m- and 8 hex digits)";
	}

	return undefined;
}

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
	const refusal = intakeRefusal(letter, sender, messageFrom);

	if (refusal) return refused(refusal);
	const standing = replyStanding(letter, sender.relation, ctx.sessionManager.getEntries());

	const shown: IncomingLetter = {
		message: {
			customType: SUBAGENT_MESSAGE_CUSTOM_TYPE,
			content: renderMessageEnvelope({ ...letter, from: sender.shownAs }, ctx.cwd, sender, standing),
			display: true,
			details: {
				letterId: letter.id,
				kind: letter.kind,
				relation: sender.relation,
				from: { name: sender.shownAs.name, agent: sender.shownAs.agent },
				replyTo: letter.replyTo,
			},
		},
		letter,
		sender,
	};

	return shown;
}

function refused(refusal: string) {
	const dropped: IncomingLetter = { refusal };

	return dropped;
}
