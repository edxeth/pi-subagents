import type { ExtensionAPI, ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { type FamilyChild, publishMessageFamily } from "../runtime/message-family.ts";
import { installInboxReceiver, type MessageReceiverOptions } from "../runtime/message-receiver.ts";
import { readOwnMessageRules } from "../runtime/message-rules.ts";
import { createSendLedger } from "../runtime/message-send-ledger.ts";
import { ownInboxPath, parentInboxSlot, prepareParentInbox, removeTemporaryInbox } from "../runtime/parent-inbox.ts";
import { completedSubagentResults, runningSubagents } from "../runtime/state.ts";
import { installTaskScope } from "../runtime/task-scope.ts";
import {
	bindTopLevelTree,
	claimTopLevelSession,
	leaveTopLevelTree,
	topLevelOwnershipRefusal,
	topLevelTreeDirectory,
	topLevelTreeJoined,
} from "../runtime/tree-identity.ts";
import { type FamilyMember, isProcessAlive } from "../runtime/tree-members.ts";
import { resolveTreeRecipient } from "../runtime/tree-send.ts";
import type { TreeMember } from "../runtime/tree-view.ts";
import { isVerifierRun } from "../runtime/verifier-children.ts";
import { recordedChildren } from "../session/child-launch-records.ts";
import { inboxPathForSession } from "../session/inbox.ts";
import { ROOT_MEMBER_ID } from "../session/tree-directory.ts";
import { registerSubagentMessageTool } from "./subagent-message.ts";
import { subagentMessageRenderers } from "./subagent-message-render.ts";
import { SUBAGENT_MESSAGE_TOOL_NAME, SUBAGENT_TOOL_NAME } from "./tool-names.ts";

/**
 * A parent's half of tree messaging (tickets 03, 04 and 07), in the main
 * extension:
 *
 * - It publishes this process's children (`message-family.ts`), so the
 *   receiver knows a letter from a child, the agent the child was launched
 *   from (for the receiver's `message-from`) and whether this session waits
 *   for that child's result, and a subagent's tool can address its own
 *   children under the rules of both sides.
 * - In a top-level session it starts the receiver of the session's own inbox
 *   at the first launch (`parent-inbox.ts`), or at session start when the
 *   session rejoins its tree: the tree directory has members
 *   (`tree-identity.ts`), or the transcript records a launch
 *   (`child-launch-records.ts`). The receiver starts, and the tool sends, only
 *   in the process that owns the session's messages (`tree-identity.ts`). It
 *   registers `subagent_message`
 *   for its running direct children. The top-level session has no agent
 *   file: its own `message-to` and `message-from` are `all`. A subagent's
 *   receiver and tool live in the child extension graph
 *   (`child-messaging.ts`), so this registers neither there; that is also
 *   where `message-to: none` removes the tool.
 *
 * Only a session that can launch subagents gets the tool, since its only
 * receivers are its children. `PI_SUBAGENT_DISABLE_MESSAGING=1` removes the
 * tool and the receiver; `deny-tools: subagent_message` removes the tool.
 */

function childByInbox(
	inbox: string,
	session: Pick<SessionManager, "getEntries">,
	ownInbox: string,
): FamilyChild | undefined {
	for (const running of runningSubagents.values()) {
		if (inboxPathForSession(running.sessionFile) !== inbox) continue;

		// A sync launch and subagent_wait both own the result through a wait.
		return {
			id: running.id,
			name: running.name,
			agent: running.agent,
			awaited: running.resultOwner?.kind === "wait",
			running: true,
		};
	}

	// A letter can be claimed after its sender finished.
	for (const ended of completedSubagentResults.values()) {
		if (ended.sessionFile && inboxPathForSession(ended.sessionFile) === inbox) {
			return { id: ended.id, name: ended.name, agent: ended.agent, awaited: false, running: false };
		}
	}

	// A resumed session has no running record of the children it launched before; its transcript has.
	const recorded = recordedChildren(session.getEntries(), ownInbox).find((child) => child.inbox === inbox);

	return recorded && { id: recorded.id, name: recorded.name, agent: recorded.agent, awaited: false, running: false };
}

/** The children this process launched, for the tree view of its sessions (`tree-members.ts`). */
function familyChildren(): FamilyMember[] {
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
		// A no-session result keeps no session path; the key only places it in the view, and nothing is written there.
		inbox: child.sessionFile ? inboxPathForSession(child.sessionFile) : `no-session:${child.id}`,
		sessionFile: child.noSession ? undefined : child.sessionFile,
		running: false,
		verifier: false,
		messageFrom: undefined,
	}));

	return [...running, ...ended];
}

/** The top-level session in its own tree view. */
function topLevelSelf(ctx: ExtensionContext, env: NodeJS.ProcessEnv): TreeMember {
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
	};
}

/** Whether the session that starts has children that may have written to it, or launched in this process. */
function wantsReceiverAtStart(ctx: ExtensionContext, env: NodeJS.ProcessEnv): boolean {
	const sessionFile = ctx.sessionManager.getSessionFile();

	// `bindTopLevelTree` ran first: a tree with members was rejoined, even after a crash before a launch result.
	if (parentInboxSlot().receiverWanted || topLevelTreeJoined()) return true;

	// A session without a file cannot be resumed, so only a launch in this process starts its receiver.
	if (!sessionFile) return false;

	// A launch by a version without a tree directory is known only from the transcript.
	return recordedChildren(ctx.sessionManager.getEntries(), ownInboxPath(sessionFile, env)).length > 0;
}

/**
 * The top-level session's receiver: it starts at the first launch and, after
 * that, at every session start of this process; it also starts at the start
 * of a session that rejoins a tree with members or whose transcript records a
 * launch.
 */
function installTopLevelReceiver(pi: ExtensionAPI, env: NodeJS.ProcessEnv, options: MessageReceiverOptions): void {
	// The parent's budgets (ADR 0006, "Budgets") charge its own task, which a prompt the human types starts. Installed
	// before the receiver, so its session_start restores the task the drain at session start charges; with
	// `subagent_status` also loaded, one installer acts per session start (`task-scope.ts`).
	installTaskScope(pi, env);
	// Before the receiver, whose place names the tree this start binds.
	pi.on("session_start", (_event, ctx) => bindTopLevelTree(ctx, env));

	const receiver = installInboxReceiver(pi, {
		...options,
		// `all`: who reaches the top-level session depends only on each sender's message-to.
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
		// A resumed session rejoins its tree: children it launched before may have written while it was away.
		startsAtSessionStart: (ctx) => wantsReceiverAtStart(ctx, env) && claimTopLevelSession(),
		prepareInbox: prepareParentInbox,
	});

	// A launch starts the receiver too, in the process that owns the session's messages only.
	const startReceiver = () => {
		if (claimTopLevelSession()) receiver.start();
	};

	// Only the runtime between its session start and shutdown may be started, so a reload never calls a stale one.
	pi.on("session_start", () => {
		parentInboxSlot().startReceiver = startReceiver;
	});

	pi.on("session_shutdown", (event) => {
		const slot = parentInboxSlot();

		if (slot.startReceiver === startReceiver) slot.startReceiver = undefined;
		leaveTopLevelTree(event.reason);

		// A reload, /new or /resume keeps the process, and children launched before still write to its inbox.
		if (event.reason === "quit") removeTemporaryInbox();
	});
}

export function registerParentMessaging(
	pi: ExtensionAPI,
	shouldRegister: (name: string) => boolean,
	env: NodeJS.ProcessEnv = process.env,
	receiverOptions: MessageReceiverOptions = {},
): void {
	if (env.PI_SUBAGENT_DISABLE_MESSAGING === "1") return;
	publishMessageFamily({ childByInbox, children: familyChildren });

	if (env.PI_SUBAGENT_SESSION) return;
	installTopLevelReceiver(pi, env, receiverOptions);

	if (!shouldRegister(SUBAGENT_MESSAGE_TOOL_NAME) || !shouldRegister(SUBAGENT_TOOL_NAME)) return;

	const { messageTo } = readOwnMessageRules(env);
	// The tree of the session that runs now: a /new or /resume binds another one.
	const ledger = createSendLedger(topLevelTreeDirectory, ROOT_MEMBER_ID);

	registerSubagentMessageTool(pi, {
		self: "root, the top-level session",
		sender: { name: "root", agent: "" },
		ownInbox: (ctx) => ownInboxPath(ctx.sessionManager.getSessionFile(), env),
		messageTo,
		ledger,
		resolveAddress: (to, ctx, kind) => {
			const notOwner = topLevelOwnershipRefusal();

			if (notOwner) return { refusal: notOwner };

			return resolveTreeRecipient(
				{
					sources: {
						directory: topLevelTreeDirectory(),
						self: topLevelSelf(ctx, env),
						parent: undefined,
						children: familyChildren(),
						alive: isProcessAlive,
					},
					messageTo,
					lastNamed: ledger.lastNamed(),
				},
				to,
				kind,
			);
		},
		renderers: subagentMessageRenderers,
	});
}
