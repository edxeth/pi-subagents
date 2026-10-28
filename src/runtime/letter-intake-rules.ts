import { formatMessageRule, type MessageRule } from "../agents/message-rule-syntax.ts";
import { isLetterId, type Letter } from "../session/inbox.ts";
import type { KnownSender } from "./letter-sender-identity.ts";
import { bodySizeRefusal, envelopeSizeRefusal } from "./message-limits.ts";
import { ruleMatches } from "./message-rules.ts";

/**
 * The rules a receiver checks a claimed letter against before it shows it
 * (ADR 0006, "Rules in agent files" and "Questions"): its own `message-from`
 * rule first, then the question and `reply_to` placement, then the body and
 * envelope size. A letter that fails one is dropped with a receipt that names it.
 *
 * Typebox-free: it runs in the child extension graph.
 */

/** Why the receiver drops a letter at intake, or undefined; `envelope` is the text it would show. */
export function intakeRefusal(
	letter: Letter,
	sender: KnownSender,
	envelope: string,
	messageFrom: MessageRule,
): string | undefined {
	if (!ruleMatches(messageFrom, sender.facts)) {
		const who = sender.relation === "other" ? "this member of its tree" : `its ${sender.relation}`;

		return `its message-from rule (${formatMessageRule(messageFrom)}) does not allow ${who}`;
	}

	// The sender's tool refuses this too; a letter written by any other means is dropped here.
	if (letter.kind === "question" && sender.relation !== "child")
		return "a question goes only from a child to its own parent";

	// The envelope header names the reply id; any other text there would add context outside the body cap.
	if (letter.replyTo !== undefined && !isLetterId(letter.replyTo)) {
		return "its reply_to is not a message id (m- and 8 hex digits)";
	}

	return bodySizeRefusal(letter.body) ?? envelopeSizeRefusal(envelope, letter.body);
}
