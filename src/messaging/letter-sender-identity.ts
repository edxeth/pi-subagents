import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { Letter } from "./inbox.ts";
import type { EnvelopeSender } from "./message-envelope.ts";
import { messageFamily } from "./message-family.ts";
import { formatMessageRule, type MessageRule } from "../agents/message-rule-syntax.ts";
import { AGENTLESS_SUBAGENT, childFacts, type MemberFacts, parentFactsFromAgent } from "./message-rules.ts";
import { isPidAlive } from "../process/pid-liveness.ts";
import { directoryMembers } from "./tree/tree-members.ts";
import { envelopeRelationOf, memberFactsIn, treePath, type TreeMember } from "./tree/tree-view.ts";

export interface ReceiverPlace {
	inbox: string;
	transcript: string | undefined;
	parent: { inbox: string; agent: string | undefined } | undefined;
	tree: string | undefined;
}

const TOP_LEVEL_NAME = "root";

export type KnownSender = EnvelopeSender & {
	facts: MemberFacts;
	shownAs: Letter["from"];
	awaited: boolean;
	running: boolean;
};

export function unknownSenderRefusal(messageFrom: MessageRule) {
	return `the sender is neither this agent's parent nor one of its children, and its message-from rule (${formatMessageRule(messageFrom)}) does not allow it`;
}

type DirectoryView = { members: TreeMember[]; self: TreeMember } | undefined;

function directoryView(here: ReceiverPlace) {
	if (!here.tree) return undefined;
	const members = directoryMembers(here.tree, isPidAlive);
	const self = members.find((member) => member.inbox === here.inbox);

	return self && { members, self };
}

function pathOf(view: DirectoryView, inbox: string) {
	const member = view?.members.find((candidate) => candidate.inbox === inbox);

	return view && member ? treePath(view.members, member) : undefined;
}

function treeSender(letter: Letter, view: NonNullable<DirectoryView>) {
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
	} satisfies KnownSender | undefined;
}

export type SenderLookup = (letter: Letter) => KnownSender | undefined;

export function senderLookup(here: ReceiverPlace, session: Pick<SessionManager, "getEntries">) {
	let view: DirectoryView;
	let read = false;

	const directory = () => {
		if (!read) {
			view = directoryView(here);
			read = true;
		}

		return view;
	};

	return ((letter) => knownSender(letter, here, session, directory())) satisfies SenderLookup;
}

function knownSender(
	letter: Letter,
	here: ReceiverPlace,
	session: Pick<SessionManager, "getEntries">,
	view: DirectoryView,
) {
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
		} satisfies KnownSender | undefined;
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
		} satisfies KnownSender | undefined;
	}

	return view && treeSender(letter, view);
}
