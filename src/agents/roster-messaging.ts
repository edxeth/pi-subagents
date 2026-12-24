import type { MessageRule } from "./message-rule-syntax.ts";
import {
	childFacts,
	DEFAULT_MESSAGE_RULE,
	type MemberFacts,
	parentFactsForChildren,
	readOwnMessageRules,
	ruleMatches,
} from "../messaging/message-rules.ts";

export interface MessagingParty {
	agent: string;
	messageTo: MessageRule;
	messageFrom: MessageRule;
	sends: boolean;
}

export interface RosterReader {
	asParent: MemberFacts;
	messageTo: MessageRule;
	messageFrom: MessageRule;
}

export function rosterReader(env: NodeJS.ProcessEnv = process.env) {
	return { asParent: parentFactsForChildren(env), ...readOwnMessageRules(env) } satisfies RosterReader;
}

function siblingFacts(agent: string) {
	return { self: false, root: false, agent, relations: ["siblings"] } satisfies MemberFacts;
}

function readerReaches(party: MessagingParty, reader: RosterReader) {
	return ruleMatches(reader.messageTo, childFacts(party.agent)) && ruleMatches(party.messageFrom, reader.asParent);
}

function reachesReader(party: MessagingParty, reader: RosterReader) {
	return (
		party.sends &&
		ruleMatches(party.messageTo, reader.asParent) &&
		ruleMatches(reader.messageFrom, childFacts(party.agent))
	);
}

function reachesSibling(sender: MessagingParty, receiver: MessagingParty) {
	return (
		sender.sends &&
		ruleMatches(sender.messageTo, siblingFacts(receiver.agent)) &&
		ruleMatches(receiver.messageFrom, siblingFacts(sender.agent))
	);
}

function siblingsLaunchedFrom(agents: readonly string[], peerCount: number) {
	if (agents.length === peerCount) return "its siblings";
	const names = agents.length > 1 ? `${agents.slice(0, -1).join(", ")} and ${agents.at(-1)}` : agents[0];

	return `siblings launched from ${names}`;
}

export function describeRosterMessaging(party: MessagingParty, peers: readonly MessagingParty[], reader: RosterReader) {
	const standard: MessagingParty = {
		agent: party.agent,
		messageTo: DEFAULT_MESSAGE_RULE,
		messageFrom: DEFAULT_MESSAGE_RULE,
		sends: true,
	};

	const sendsTo = peers.flatMap((peer) => (reachesSibling(party, peer) ? [peer.agent] : []));
	const hearsFrom = peers.flatMap((peer) => (reachesSibling(peer, party) ? [peer.agent] : []));

	const effects = [
		readerReaches(standard, reader) && !readerReaches(party, reader) ? "you cannot message it" : undefined,
		reachesReader(standard, reader) && !reachesReader(party, reader) ? "it cannot message you" : undefined,
		sendsTo.length > 0 ? `it can message ${siblingsLaunchedFrom(sendsTo, peers.length)}` : undefined,
		hearsFrom.length > 0 ? `${siblingsLaunchedFrom(hearsFrom, peers.length)} can message it` : undefined,
	].filter((effect): effect is string => effect !== undefined);

	return effects.length > 0 ? effects.join("; ") : undefined;
}
