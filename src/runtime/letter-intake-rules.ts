import { formatMessageRule, type MessageRule } from "../agents/message-rule-syntax.ts";
import { isLetterId, type Letter } from "../session/inbox.ts";
import type { KnownSender } from "./letter-sender-identity.ts";
import { bodySizeRefusal, envelopeSizeRefusal } from "./message-limits.ts";
import { ruleMatches } from "./message-rules.ts";

export function intakeRefusal(letter: Letter, sender: KnownSender, envelope: string, messageFrom: MessageRule) {
	if (!ruleMatches(messageFrom, sender.facts)) {
		const who = sender.relation === "other" ? "this member of its tree" : `its ${sender.relation}`;

		return `its message-from rule (${formatMessageRule(messageFrom)}) does not allow ${who}`;
	}

	if (letter.kind === "question" && sender.relation !== "child")
		return "a question goes only from a child to its own parent";

	if (letter.kind === "interrupt" && sender.relation !== "parent")
		return "an interrupt goes only from a parent to its own child";

	if (letter.kind === "background" && sender.relation !== "parent")
		return "a background move goes only from a parent to its own child";

	if (letter.replyTo !== undefined && !isLetterId(letter.replyTo)) {
		return "its reply_to is not a message id (m- and 8 hex digits)";
	}

	return bodySizeRefusal(letter.body) ?? envelopeSizeRefusal(envelope, letter.body);
}
