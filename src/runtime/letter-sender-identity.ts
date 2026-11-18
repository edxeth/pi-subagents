import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { Letter } from "../session/inbox.ts";
import type { EnvelopeSender } from "./message-envelope.ts";
import { messageFamily } from "./message-family.ts";
import { formatMessageRule, type MessageRule } from "../agents/message-rule-syntax.ts";
import { AGENTLESS_SUBAGENT, childFacts, type MemberFacts, parentFactsFromAgent } from "./message-rules.ts";
import type { ReceiverPlace } from "./message-receiver.ts";
import { isPidAlive } from "./pid-liveness.ts";
import { directoryMembers } from "./tree-members.ts";
import { envelopeRelationOf, memberFactsIn, treePath, type TreeMember } from "./tree-view.ts";

/**
 * Who sent a letter, as the receiver's runtime knows it (ADR 0006, "Trust
 * boundary": the relation comes from the receiver's own facts, never from a
 * letter field). In order: the parent its launch named (`PI_SUBAGENT_PARENT_INBOX`),
 * a child this session launched (`message-family.ts`: running, ended, or
 * recorded in its transcript), then any other member the tree directory
 * records (ticket 12), whose relation is derived from the records' parent
 * links. A sender none of these knows is dropped.
 *
 * Typebox-free: the receiver runs in the child extension graph.
 */

/** The name the top-level session writes into its letters (`src/tools/parent-messaging.ts`). */
const TOP_LEVEL_NAME = "root";

/**
 * Who sent a letter, from this receiver's own facts: `facts` is what its
 * `message-from` rule matches; `shownAs` the name and agent the envelope
 * shows; `awaited` when this session waits for that child's result;
 * `running` when the sender is a child this process runs now.
 */
export type KnownSender = EnvelopeSender & {
	facts: MemberFacts;
	shownAs: Letter["from"];
	awaited: boolean;
	running: boolean;
};

/** The drop reason for a sender that is neither family nor a member the tree directory records. */
export function unknownSenderRefusal(messageFrom: MessageRule): string {
	return `the sender is neither this agent's parent nor one of its children, and its message-from rule (${formatMessageRule(messageFrom)}) does not allow it`;
}

/** The receiver's view of the tree directory: every member, and the receiver's own record among them. */
type DirectoryView = { members: TreeMember[]; self: TreeMember } | undefined;

function directoryView(here: ReceiverPlace): DirectoryView {
	if (!here.tree) return undefined;
	const members = directoryMembers(here.tree, isPidAlive);
	const self = members.find((member) => member.inbox === here.inbox);

	return self && { members, self };
}

function pathOf(view: DirectoryView, inbox: string): string | undefined {
	const member = view?.members.find((candidate) => candidate.inbox === inbox);

	return view && member ? treePath(view.members, member) : undefined;
}

/** A member the directory records that is neither the receiver's launch parent nor a child it knows. */
function treeSender(letter: Letter, view: NonNullable<DirectoryView>): KnownSender | undefined {
	const sender = view.members.find((member) => member.inbox === letter.from.inbox);

	if (!sender || sender === view.self) return undefined;
	const facts = memberFactsIn(view.members, view.self, sender);
	const agent = sender.agent ?? (sender.root ? "" : AGENTLESS_SUBAGENT);

	return {
		relation: envelopeRelationOf(facts),
		id: sender.id,
		path: treePath(view.members, sender),
		facts,
		shownAs: { ...letter.from, name: sender.name, agent },
		awaited: false,
		running: false,
	};
}

/** The sender of a letter as this receiver knows it, or undefined for anyone else (`senderLookup`). */
export type SenderLookup = (letter: Letter) => KnownSender | undefined;

/**
 * The sender of each letter as this receiver knows it, or undefined for anyone
 * else. The rule facts and the shown identity come from the launch (the
 * parent's agent), the launch record (a child's name and agent) or the
 * directory record, never from the letter; only a parent's name, which no
 * launch passes and no record holds yet, is the letter's own.
 *
 * One lookup serves one drain of the receiver, or one recovery pass, and reads
 * the tree directory (every member record, and a check of each member's
 * process) at most once, when its first letter needs it: letters held behind a
 * full delivery window are looked up on every drain, and reading the directory
 * for each of them multiplied that work by the number of held letters. A record
 * that changes during a drain is read at the next one; every folder event and
 * every 1 s poll drains.
 */
export function senderLookup(here: ReceiverPlace, session: Pick<SessionManager, "getEntries">): SenderLookup {
	let view: DirectoryView;
	let read = false;

	const directory = (): DirectoryView => {
		if (!read) {
			view = directoryView(here);
			read = true;
		}

		return view;
	};

	return (letter) => knownSender(letter, here, session, directory());
}

function knownSender(
	letter: Letter,
	here: ReceiverPlace,
	session: Pick<SessionManager, "getEntries">,
	view: DirectoryView,
): KnownSender | undefined {
	const path = pathOf(view, letter.from.inbox);
	const { parent } = here;

	if (parent !== undefined && letter.from.inbox === parent.inbox) {
		const facts = parentFactsFromAgent(parent.agent);
		const name = facts.root ? TOP_LEVEL_NAME : letter.from.name;

		return {
			relation: "parent",
			path,
			facts,
			shownAs: { ...letter.from, name, agent: parent.agent ?? letter.from.agent },
			awaited: false,
			running: false,
		};
	}

	const child = messageFamily()?.childByInbox(letter.from.inbox, session, here.inbox);

	if (child) {
		return {
			relation: "child",
			id: child.id,
			path,
			facts: childFacts(child.agent),
			shownAs: { ...letter.from, name: child.name, agent: child.agent ?? AGENTLESS_SUBAGENT },
			awaited: child.awaited,
			running: child.running,
		};
	}

	return view && treeSender(letter, view);
}
