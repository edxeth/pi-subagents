import { formatMessageRule, type MessageRule } from "../agents/message-rule-syntax.ts";
import type { Letter } from "./inbox.ts";
import { isLetterId } from "../session/inbox-names.ts";
import { KIND_DIRECTIONS } from "./kind-direction.ts";
import type { KnownSender } from "./letter-sender-identity.ts";
import { ruleMatches } from "./message-rules.ts";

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
