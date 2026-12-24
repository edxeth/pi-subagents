import { childSessionFile, messagingOff } from "../../launch/child-launch-env.ts";
import type { ExtensionAPI, ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { type FamilyChild, publishMessageFamily } from "../message-family.ts";
import { installInboxReceiver, type MessageReceiverOptions } from "../message-receiver.ts";
import { readOwnMessageRules } from "../message-rules.ts";
import { createSendLedger } from "../message-send-ledger.ts";
import { ownInboxPath, parentInboxSlot, prepareParentInbox, removeTemporaryInbox } from "../parent-inbox.ts";
import { completedSubagentResults, runningSubagents } from "../../child-run/state.ts";
import { installTaskScope } from "../../observe/task-scope.ts";
import {
	bindTopLevelTree,
	claimTopLevelSession,
	leaveTopLevelTree,
	topLevelOwnershipRefusal,
	topLevelTreeDirectory,
	topLevelTreeJoined,
} from "../tree/tree-identity.ts";
import { isPidAlive } from "../../process/pid-liveness.ts";
import { type FamilyMember } from "../tree/tree-members.ts";
import { advertisedGroups } from "../tree/group-address.ts";
import { resolveTreeGroup, resolveTreeRecipient, type TreeSendInput } from "../tree/tree-send.ts";
import type { TreeMember } from "../tree/tree-view.ts";
import { isVerifierRun } from "../../vf/verifier-children.ts";
import { recordedChildren } from "../../session/child-launch-records.ts";
import { inboxPathForSession } from "../inbox.ts";
import { ROOT_MEMBER_ID } from "../tree/tree-directory.ts";
import { registerSubagentMessageTool } from "./subagent-message.ts";
import { SUBAGENT_MESSAGE_TOOL_NAME, SUBAGENT_TOOL_NAME } from "../../tools/tool-names.ts";

function childByInbox(inbox: string, session: Pick<SessionManager, "getEntries">, ownInbox: string) {
	for (const running of runningSubagents.values()) {
		if (inboxPathForSession(running.sessionFile) !== inbox) continue;

		return {
			id: running.id,
			name: running.name,
			agent: running.agent,
			awaited: running.resultOwner?.kind === "wait",
			running: true,
		};
	}

	for (const ended of completedSubagentResults.values()) {
		if (ended.sessionFile && inboxPathForSession(ended.sessionFile) === inbox) {
			return {
				id: ended.id,
				name: ended.name,
				agent: ended.agent,
				awaited: false,
				running: false,
			} satisfies FamilyChild;
		}
	}

	const recorded = recordedChildren(session.getEntries(), ownInbox).find((child) => child.inbox === inbox);

	return (
		recorded &&
		({
			id: recorded.id,
			name: recorded.name,
			agent: recorded.agent,
			awaited: false,
			running: false,
		} satisfies FamilyChild)
	);
}

function familyChildren() {
	const running = [...runningSubagents.values()].map((child) => ({
		runId: child.id,
		name: child.name,
		agent: child.agent,
		inbox: inboxPathForSession(child.sessionFile),
		sessionFile: child.noSession ? undefined : child.sessionFile,
		running: true,
		verifier: isVerifierRun(child),
		messageFrom: child.launchMetadata?.messageFrom,
	}));

	const ended = [...completedSubagentResults.values()].map((child) => ({
		runId: child.id,
		name: child.name,
		agent: child.agent,
		inbox: child.sessionFile ? inboxPathForSession(child.sessionFile) : `no-session:${child.id}`,
		sessionFile: child.noSession ? undefined : child.sessionFile,
		running: false,
		verifier: false,
		messageFrom: undefined,
	}));

	return [...running, ...ended] satisfies FamilyMember[];
}

function topLevelSelf(ctx: ExtensionContext, env: NodeJS.ProcessEnv) {
	const rules = readOwnMessageRules(env);

	return {
		id: ROOT_MEMBER_ID,
		aliases: [],
		name: "root",
		agent: undefined,
		inbox: ownInboxPath(ctx.sessionManager.getSessionFile(), env),
		parentInbox: undefined,
		root: true,
		sessionFile: ctx.sessionManager.getSessionFile() ?? undefined,
		running: true,
		verifier: false,
		messageTo: rules.messageTo,
		messageFrom: rules.messageFrom,
	} satisfies TreeMember;
}

function wantsReceiverAtStart(ctx: ExtensionContext, env: NodeJS.ProcessEnv) {
	const sessionFile = ctx.sessionManager.getSessionFile();

	if (parentInboxSlot().receiverWanted || topLevelTreeJoined()) return true;

	if (!sessionFile) return false;

	return recordedChildren(ctx.sessionManager.getEntries(), ownInboxPath(sessionFile, env)).length > 0;
}

function installTopLevelReceiver(pi: ExtensionAPI, env: NodeJS.ProcessEnv, options: MessageReceiverOptions) {
	installTaskScope(pi, env);
	pi.on("session_start", (_event, ctx) => bindTopLevelTree(ctx, env));

	const receiver = installInboxReceiver(pi, {
		...options,
		messageFrom: readOwnMessageRules(env).messageFrom,
		place: (ctx) => {
			const sessionFile = ctx.sessionManager.getSessionFile() ?? undefined;

			return {
				inbox: ownInboxPath(sessionFile, env),
				transcript: sessionFile,
				parent: undefined,
				tree: topLevelTreeDirectory(),
			};
		},
		startsAtSessionStart: (ctx) => wantsReceiverAtStart(ctx, env) && claimTopLevelSession(),
		prepareInbox: prepareParentInbox,
	});

	const startReceiver = () => {
		if (claimTopLevelSession()) receiver.start();
	};

	pi.on("session_start", () => {
		parentInboxSlot().startReceiver = startReceiver;
	});

	pi.on("session_shutdown", (event) => {
		const slot = parentInboxSlot();

		if (slot.startReceiver === startReceiver) slot.startReceiver = undefined;
		leaveTopLevelTree(event.reason);

		if (event.reason === "quit") removeTemporaryInbox();
	});
}

export function registerParentMessaging(
	pi: ExtensionAPI,
	shouldRegister: (name: string) => boolean,
	env: NodeJS.ProcessEnv = process.env,
	receiverOptions: MessageReceiverOptions = {},
) {
	if (messagingOff(env)) return;
	publishMessageFamily({ childByInbox, children: familyChildren });

	if (childSessionFile(env)) return;
	installTopLevelReceiver(pi, env, receiverOptions);

	if (!shouldRegister(SUBAGENT_MESSAGE_TOOL_NAME) || !shouldRegister(SUBAGENT_TOOL_NAME)) return;

	const { messageTo } = readOwnMessageRules(env);
	const ledger = createSendLedger(topLevelTreeDirectory, ROOT_MEMBER_ID);
	const groups = advertisedGroups(messageTo, { launchesChildren: true, hasParent: false });

	const treeInput = (ctx: ExtensionContext) =>
		({
			sources: {
				directory: topLevelTreeDirectory(),
				self: topLevelSelf(ctx, env),
				parent: undefined,
				children: familyChildren(),
				alive: isPidAlive,
			},
			messageTo,
			lastNamed: ledger.lastNamed(),
			groups,
		}) satisfies TreeSendInput;

	registerSubagentMessageTool(pi, {
		self: "root, the top-level session",
		launchesChildren: true,
		reachesParent: false,
		sender: { name: "root", agent: "" },
		ownInbox: (ctx) => ownInboxPath(ctx.sessionManager.getSessionFile(), env),
		messageTo,
		groups,
		ledger,
		resolveAddress: (to, ctx, kind) => {
			const notOwner = topLevelOwnershipRefusal();

			if (notOwner) return { refusal: notOwner };

			return resolveTreeRecipient(treeInput(ctx), to, kind);
		},
		resolveGroup: (to, ctx) => {
			const notOwner = topLevelOwnershipRefusal();

			if (notOwner) return { refusal: notOwner };

			return resolveTreeGroup(treeInput(ctx), to);
		},
	});
}
