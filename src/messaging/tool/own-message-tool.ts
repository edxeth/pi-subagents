import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { agentTag } from "../../agents/agent-tag.ts";
import { childSessionFile } from "../../launch-contract/child-launch-env.ts";
import { ownLetterAgent, parentFactsFromAgent, readOwnMessageRules, ruleMatches } from "../message-rules.ts";
import { createSendLedger } from "../message-send-ledger.ts";
import type { AskParent } from "../questions/child-question.ts";
import type { Refusal } from "../../text/refusal.ts";
import { advertisedGroups } from "../tree/group-address.ts";
import { ROOT_MEMBER_ID } from "../tree/tree-directory.ts";
import type { FamilyMember, TreeSources } from "../tree/tree-members.ts";
import { ownTreeMember } from "../tree/tree-membership.ts";
import { resolveTreeGroup, resolveTreeRecipient, type TreeSendInput } from "../tree/tree-send.ts";
import { ROOT_NAME } from "../tree/tree-view.ts";
import { registerSubagentMessageTool } from "./subagent-message.ts";

export interface OwnTreePlace {
	directory(): string | undefined;
	parent: TreeSources["parent"];
	launchesChildren: boolean;
	children(): readonly FamilyMember[];
	parentGone?: () => boolean;
	claimToSend?: () => Refusal | undefined;
	askParent?: AskParent;
}

// WARNING: subagent_message as this session sends it, launched or top-level: who it is, what its rules reach and the tree it addresses all come from its environment and its place here.
export function registerOwnMessageTool(pi: ExtensionAPI, env: NodeJS.ProcessEnv, place: OwnTreePlace) {
	const { parent, launchesChildren, claimToSend } = place;
	const { messageTo } = readOwnMessageRules(env);
	const launchedFile = childSessionFile(env);
	const launched = launchedFile === undefined ? undefined : ownTreeMember(env, launchedFile);
	const sender = { name: launched?.name ?? ROOT_NAME, agent: ownLetterAgent(env) };
	const ledger = createSendLedger(() => place.directory(), launched?.id ?? ROOT_MEMBER_ID);
	const groups = advertisedGroups(messageTo, { launchesChildren, hasParent: parent !== undefined });

	const self = (ctx: ExtensionContext) =>
		launched ?? ownTreeMember(env, ctx.sessionManager.getSessionFile() ?? undefined);

	const input = (ctx: ExtensionContext) =>
		({
			sources: {
				directory: place.directory(),
				self: self(ctx),
				parent,
				children: launchesChildren ? place.children() : [],
			},
			messageTo,
			lastNamed: ledger.lastNamed(),
			groups,
			parentGone: place.parentGone,
		}) satisfies TreeSendInput;

	const claimed = <Resolved>(resolve: () => Resolved) => {
		const refusal = claimToSend?.();

		return refusal ? { refusal } : resolve();
	};

	registerSubagentMessageTool(pi, {
		self: launched ? `${sender.name} ${agentTag(sender.agent)}` : `${ROOT_NAME}, the top-level session`,
		sender,
		ownInbox: (ctx) => self(ctx).inbox,
		messageTo,
		launchesChildren,
		reachesParent: parent !== undefined && ruleMatches(messageTo, parentFactsFromAgent(parent.agent)),
		groups,
		ledger,
		resolveAddress: (to, ctx, kind) => claimed(() => resolveTreeRecipient(input(ctx), to, kind)),
		resolveGroup: (to, ctx) => claimed(() => resolveTreeGroup(input(ctx), to)),
		askParent: place.askParent,
	});
}
