import { childSessionFile, messagingOff } from "../../launch-contract/child-launch-env.ts";
import type { ExtensionAPI, ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { type FamilyChild, publishMessageFamily } from "../message-family.ts";
import { installInboxReceiver, type MessageReceiverOptions } from "../message-receiver.ts";
import { readOwnMessageRules } from "../message-rules.ts";
import {
	ownInboxPath,
	parentReceiverWanted,
	prepareParentInbox,
	publishParentReceiver,
	removeTemporaryInbox,
	withdrawParentReceiver,
} from "../parent-inbox.ts";
import { completedSubagentResults, runningSubagents } from "../../child-run/state.ts";
import {
	bindTopLevelTree,
	claimTopLevelSession,
	claimTopLevelSessionToSend,
	leaveTopLevelTree,
	topLevelTreeDirectory,
	topLevelTreeJoined,
} from "../tree/tree-identity.ts";
import { type FamilyMember } from "../tree/tree-members.ts";
import { isVerifierRun } from "../../child-run/verifier-children.ts";
import { recordedChildren } from "../../session/child-launch-records.ts";
import { inboxPathForSession } from "../inbox.ts";
import { registerOwnMessageTool } from "./own-message-tool.ts";
import { SUBAGENT_MESSAGE_TOOL_NAME, SUBAGENT_TOOL_NAME } from "../../tools/tool-names.ts";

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

function childByInbox(inbox: string, session: Pick<SessionManager, "getEntries">, ownInbox: string) {
	const child = familyChildren().find((member) => member.inbox === inbox);

	if (child) {
		return {
			id: child.runId,
			name: child.name,
			agent: child.agent,
			awaited: child.running && runningSubagents.get(child.runId)?.resultOwner?.kind === "wait",
			running: child.running,
		} satisfies FamilyChild;
	}

	const recorded = recordedChildren(session.getEntries(), ownInbox).find((member) => member.inbox === inbox);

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

function wantsReceiverAtStart(ctx: ExtensionContext, env: NodeJS.ProcessEnv) {
	const sessionFile = ctx.sessionManager.getSessionFile();

	if (parentReceiverWanted() || topLevelTreeJoined()) return true;

	if (!sessionFile) return false;

	return recordedChildren(ctx.sessionManager.getEntries(), ownInboxPath(sessionFile, env)).length > 0;
}

function installTopLevelReceiver(pi: ExtensionAPI, env: NodeJS.ProcessEnv, options: MessageReceiverOptions) {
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

	pi.on("session_start", () => publishParentReceiver(startReceiver));

	pi.on("session_shutdown", (event) => {
		withdrawParentReceiver(startReceiver);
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

	registerOwnMessageTool(pi, env, {
		directory: topLevelTreeDirectory,
		parent: undefined,
		launchesChildren: true,
		children: familyChildren,
		claimToSend: claimTopLevelSessionToSend,
	});
}
