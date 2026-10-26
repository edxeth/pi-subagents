import type { ExtensionAPI, SessionManager } from "@earendil-works/pi-coding-agent";
import { type FamilyChild, type MessageAddress, publishMessageFamily } from "../runtime/message-family.ts";
import { installInboxReceiver, type MessageReceiverOptions } from "../runtime/message-receiver.ts";
import { resolveChildTarget } from "../runtime/message-targets.ts";
import { ownInboxPath, parentInboxSlot, prepareParentInbox, removeTemporaryInbox } from "../runtime/parent-inbox.ts";
import { completedSubagentResults, runningSubagents } from "../runtime/state.ts";
import { installTaskScope } from "../runtime/task-scope.ts";
import { recordedChildren } from "../session/child-launch-records.ts";
import { inboxPathForSession } from "../session/inbox.ts";
import { registerSubagentMessageTool } from "./subagent-message.ts";
import { subagentMessageRenderers } from "./subagent-message-render.ts";
import { SUBAGENT_MESSAGE_TOOL_NAME, SUBAGENT_TOOL_NAME } from "./tool-names.ts";

/**
 * A parent's half of tree messaging (tickets 03 and 04), in the main
 * extension:
 *
 * - It publishes this process's children (`message-family.ts`), so the
 *   receiver knows a letter from a child and whether this session waits for
 *   that child's result, and a subagent's tool can address its own children.
 * - In a top-level session it starts the receiver of the session's own inbox
 *   at the first launch (`parent-inbox.ts`), or at session start when the
 *   transcript records a launch (a resumed session rejoins its tree,
 *   `child-launch-records.ts`), and registers `subagent_message`
 *   for its running direct children. A subagent's receiver and tool live in
 *   the child extension graph (`child-messaging.ts`), so this registers
 *   neither there.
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
		return { id: running.id, name: running.name, awaited: running.resultOwner?.kind === "wait" };
	}

	// A letter can be claimed after its sender finished.
	for (const ended of completedSubagentResults.values()) {
		if (ended.sessionFile && inboxPathForSession(ended.sessionFile) === inbox) {
			return { id: ended.id, name: ended.name, awaited: false };
		}
	}

	// A resumed session has no running record of the children it launched before; its transcript has.
	const recorded = recordedChildren(session.getEntries(), ownInbox).find((child) => child.inbox === inbox);

	return recorded && { id: recorded.id, name: recorded.name, awaited: false };
}

function resolveChild(to: string): MessageAddress {
	const target = resolveChildTarget(to, runningSubagents.values(), completedSubagentResults.values());

	if (!target.child) return { refusal: target.refusal };

	return {
		recipient: { label: target.child.name, inbox: inboxPathForSession(target.child.sessionFile) },
		relation: "child",
	};
}

/**
 * The top-level session's receiver: it starts at the first launch and, after
 * that, at every session start of this process; it also starts at the start
 * of a session whose transcript records a launch.
 */
function installTopLevelReceiver(pi: ExtensionAPI, env: NodeJS.ProcessEnv, options: MessageReceiverOptions): void {
	// The parent's budgets (ADR 0006, "Budgets") charge its own task, which a prompt the human types starts. Installed
	// before the receiver, so its session_start restores the task the drain at session start charges; with
	// `subagent_status` also loaded, one installer acts per session start (`task-scope.ts`).
	installTaskScope(pi, env);

	const receiver = installInboxReceiver(pi, {
		...options,
		place: (ctx) => {
			const sessionFile = ctx.sessionManager.getSessionFile() ?? undefined;

			return { inbox: ownInboxPath(sessionFile, env), transcript: sessionFile, parentInbox: undefined };
		},
		// A resumed session rejoins its tree: children it launched before may have written while it was away.
		startsAtSessionStart: (ctx) => {
			const sessionFile = ctx.sessionManager.getSessionFile();

			// A session without a file cannot be resumed, so only a launch in this process starts its receiver.
			if (parentInboxSlot().receiverWanted || !sessionFile) return parentInboxSlot().receiverWanted;

			return recordedChildren(ctx.sessionManager.getEntries(), ownInboxPath(sessionFile, env)).length > 0;
		},
		prepareInbox: prepareParentInbox,
	});

	// Only the runtime between its session start and shutdown may be started, so a reload never calls a stale one.
	pi.on("session_start", () => {
		parentInboxSlot().startReceiver = receiver.start;
	});

	pi.on("session_shutdown", (event) => {
		const slot = parentInboxSlot();

		if (slot.startReceiver === receiver.start) slot.startReceiver = undefined;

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
	publishMessageFamily({ childByInbox, resolveChild });

	if (env.PI_SUBAGENT_SESSION) return;
	installTopLevelReceiver(pi, env, receiverOptions);

	if (!shouldRegister(SUBAGENT_MESSAGE_TOOL_NAME) || !shouldRegister(SUBAGENT_TOOL_NAME)) return;

	registerSubagentMessageTool(pi, {
		self: "root, the top-level session",
		sender: { name: "root", agent: "" },
		ownInbox: (ctx) => ownInboxPath(ctx.sessionManager.getSessionFile(), env),
		reach: "your running subagents, by name or id",
		resolveAddress: resolveChild,
		renderers: subagentMessageRenderers,
	});
}
