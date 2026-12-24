import {
	childAgent,
	childAutoExits,
	childMaySpawn,
	childName,
	childSessionFile,
	isInteractiveChild,
	isWrapUpRun,
	launchedParent,
	messagingOff,
} from "../../launch/child-launch-env.ts";
import { agentTag } from "../../agents/agent-tag.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { messageFamily } from "../message-family.ts";
import { installMessageReceiver } from "../message-receiver.ts";
import {
	AGENTLESS_SUBAGENT,
	canAskParent,
	parentFactsFromAgent,
	readOwnMessageRules,
	ruleMatches,
} from "../message-rules.ts";
import { createSendLedger } from "../message-send-ledger.ts";
import { launchedParentGone } from "../../child/parent-presence.ts";
import { installChildTreeMembership } from "../tree/tree-membership.ts";
import { isPidAlive } from "../../process/pid-liveness.ts";
import { type TreeSources } from "../tree/tree-members.ts";
import { advertisedGroups } from "../tree/group-address.ts";
import { resolveTreeGroup, resolveTreeRecipient, type TreeSendInput } from "../tree/tree-send.ts";
import type { TreeMember } from "../tree/tree-view.ts";
import { inboxPathForSession } from "../inbox.ts";
import { memberIdForInbox } from "../tree/tree-directory.ts";
import { isVerifierAttemptSession } from "../../vf/run/verifier-attempt-marker.ts";
import { createAskParent, createLateReceiptCheck } from "../questions/child-question.ts";
import type { QuestionOutcome } from "../questions/question-outcome.ts";
import { installChildMessageRulesSection } from "./message-rules-section.ts";
import { registerSubagentMessageTool } from "./subagent-message.ts";
import { SUBAGENT_MESSAGE_TOOL_NAME, SUBAGENT_WAIT_ANSWER_TOOL_NAME } from "../../tools/tool-names.ts";
import type { AnswerWaitDeclaration } from "../questions/answer-wait-declaration.ts";
import { registerAnswerWaitTool } from "../questions/answer-wait-tool.ts";
import { installLateReceiptWatch } from "../questions/late-receipt-watch.ts";

const MS_PER_SECOND = 1000;

const LATE_DECLINE_TYPE = "pi-subagent-question-declined";

function waitHint(env: NodeJS.ProcessEnv, waitTool: boolean, deadlineMs: number) {
	const deadline = `at the reply deadline (${Math.round(deadlineMs / MS_PER_SECOND)} s after you asked)`;

	if (waitTool) {
		return `When you cannot go on without the answer, call ${SUBAGENT_WAIT_ANSWER_TOOL_NAME}: it returns when the answer arrives, and ${deadline} it ends your run as "needs input" with this question.`;
	}

	if (isInteractiveChild(env) && childAutoExits(env)) {
		return `When you cannot go on without the answer, end your turn: this session stays open until the answer arrives and starts your next turn, and ${deadline} your run ends as "needs input" with this question.`;
	}

	if (isInteractiveChild(env)) {
		return `When you cannot go on without the answer, end your turn: this session stays open, and the answer starts your next turn when it arrives. ${deadline[0].toUpperCase()}${deadline.slice(1)} you are told that no answer came; the question stays open, and a later answer still starts your next turn.`;
	}

	return 'If your run ends before it arrives, the run ends as "needs input" with this question.';
}

export function installChildMessaging(
	pi: ExtensionAPI,
	env: NodeJS.ProcessEnv,
	deniedTools: readonly string[],
	outcome: QuestionOutcome,
	deadlineMs: number,
	answerWait: AnswerWaitDeclaration,
) {
	const directory = installChildTreeMembership(pi, env);
	const receiver = installMessageReceiver(pi, env);
	const sessionFile = childSessionFile(env);

	if (messagingOff(env) || !sessionFile || isVerifierAttemptSession(sessionFile)) return;

	const { messageTo, messageFrom } = readOwnMessageRules(env);
	const parent = launchedParent(env);
	const parentInbox = parent?.inbox;
	const spawns = childMaySpawn(deniedTools);

	const sends =
		!isWrapUpRun(env) &&
		!deniedTools.includes(SUBAGENT_MESSAGE_TOOL_NAME) &&
		messageTo !== "none" &&
		(!!parentInbox || spawns);

	if (sends || (receiver && messageFrom !== "none")) installChildMessageRulesSection(pi);

	if (!sends) return;
	const name = childName(env);
	const agent = childAgent(env) ?? AGENTLESS_SUBAGENT;
	const ownInbox = inboxPathForSession(sessionFile);

	const self: TreeMember = {
		id: memberIdForInbox(ownInbox),
		aliases: [],
		name,
		agent: childAgent(env),
		inbox: ownInbox,
		parentInbox,
		root: false,
		sessionFile,
		running: true,
		verifier: false,
		messageTo,
		messageFrom,
	};

	const waitTool =
		parent !== undefined &&
		!isInteractiveChild(env) &&
		canAskParent(messageTo, deniedTools, parentFactsFromAgent(parent.agent));

	const parentGone = launchedParentGone(env);

	if (waitTool) {
		registerAnswerWaitTool(pi, {
			outcome,
			deadlineMs,
			unreadWake: () => receiver?.unreadWake(),
			parentGone,
			reopenInbox: () => receiver?.reopenForWait(),
			declaration: answerWait,
		});
	}

	const lateReceipts = installLateReceiptWatch(
		pi,
		createLateReceiptCheck(outcome, (text) =>
			pi.sendMessage({ customType: LATE_DECLINE_TYPE, content: text, display: true }, { triggerTurn: false }),
		),
	);

	const sources = () =>
		({
			directory,
			self,
			parent,
			children: spawns ? (messageFamily()?.children() ?? []) : [],
			alive: isPidAlive,
		}) satisfies TreeSources;

	const ledger = createSendLedger(() => directory, self.id);
	const groups = advertisedGroups(messageTo, { launchesChildren: spawns, hasParent: parent !== undefined });

	const treeInput = () =>
		({ sources: sources(), messageTo, lastNamed: ledger.lastNamed(), groups, parentGone }) satisfies TreeSendInput;

	registerSubagentMessageTool(pi, {
		self: `${name} ${agentTag(agent)}`,
		sender: { name, agent },
		ownInbox: () => ownInbox,
		messageTo,
		launchesChildren: spawns,
		reachesParent: parent !== undefined && ruleMatches(messageTo, parentFactsFromAgent(parent.agent)),
		groups,
		ledger,
		resolveAddress: (to, _ctx, kind) => resolveTreeRecipient(treeInput(), to, kind),
		resolveGroup: (to) => resolveTreeGroup(treeInput(), to),
		askParent: createAskParent(outcome, parentGone, waitHint(env, waitTool, deadlineMs), (ctx) =>
			lateReceipts.watch(ctx),
		),
	});
}
