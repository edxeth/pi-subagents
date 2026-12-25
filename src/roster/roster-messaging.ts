import type { ResolvedAgentDefinition } from "../agents/definitions.ts";
import type { MessageRule } from "../agents/message-rule-syntax.ts";
import {
	canAskParent,
	childFacts,
	DEFAULT_MESSAGE_RULE,
	type MemberFacts,
	parentFactsForChildren,
	readOwnMessageRules,
	ruleMatches,
} from "../messaging/message-rules.ts";
import { resolveDenyTools } from "../tools/policy.ts";
import { SUBAGENT_MESSAGE_TOOL_NAME } from "../tools/tool-names.ts";

interface MessagingParty {
	agent: string;
	messageTo: MessageRule;
	messageFrom: MessageRule;
	sends: boolean;
}

interface RosterReader {
	asParent: MemberFacts;
	messageTo: MessageRule;
	messageFrom: MessageRule;
}

function messagingParty(agent: ResolvedAgentDefinition) {
	const verifier = agent.llmAsVerifier === true;

	return {
		agent: agent.name,
		messageTo: agent.messageTo ?? DEFAULT_MESSAGE_RULE,
		messageFrom: verifier ? "none" : (agent.messageFrom ?? DEFAULT_MESSAGE_RULE),
		sends: !verifier && agent.messageTo !== "none" && !resolveDenyTools(agent).has(SUBAGENT_MESSAGE_TOOL_NAME),
	} satisfies MessagingParty;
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

function describeRosterMessaging(party: MessagingParty, peers: readonly MessagingParty[], reader: RosterReader) {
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

export function rosterMessaging(agents: readonly ResolvedAgentDefinition[]) {
	const reader: RosterReader = { asParent: parentFactsForChildren(), ...readOwnMessageRules(process.env) };
	const peers = agents.map(messagingParty);

	return (agent: ResolvedAgentDefinition) => {
		const party = messagingParty(agent);

		return {
			asksParent: party.sends && canAskParent(party.messageTo, [...resolveDenyTools(agent)], reader.asParent),
			messagingSummary: describeRosterMessaging(party, peers, reader),
		};
	};
}
