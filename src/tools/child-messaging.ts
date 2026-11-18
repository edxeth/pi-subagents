import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { messageFamily } from "../runtime/message-family.ts";
import { installMessageReceiver } from "../runtime/message-receiver.ts";
import {
	canAskParent,
	launchedParentAgent,
	parentFactsFromAgent,
	readOwnMessageRules,
	ruleMatches,
} from "../runtime/message-rules.ts";
import { createSendLedger } from "../runtime/message-send-ledger.ts";
import { launchedParentGone } from "../runtime/parent-presence.ts";
import { installChildTreeMembership } from "../runtime/tree-membership.ts";
import { isPidAlive } from "../runtime/pid-liveness.ts";
import { type TreeSources } from "../runtime/tree-members.ts";
import { resolveTreeRecipient } from "../runtime/tree-send.ts";
import type { TreeMember } from "../runtime/tree-view.ts";
import { inboxPathForSession } from "../session/inbox.ts";
import { memberIdForInbox } from "../session/tree-directory.ts";
import { isVerifierAttemptSession } from "../session/verifier-attempt-marker.ts";
import { createAskParent, createLateReceiptCheck } from "./child-question.ts";
import type { QuestionOutcome } from "./question-outcome.ts";
import { registerSubagentMessageTool } from "./subagent-message.ts";
import { PI_SUBAGENT_TIMEOUT_WRAP_UP } from "./timeout-reminders.ts";
import { SUBAGENT_MESSAGE_TOOL_NAME, SUBAGENT_TOOL_NAME, SUBAGENT_WAIT_ANSWER_TOOL_NAME } from "./tool-names.ts";
import type { AnswerWaitDeclaration } from "./answer-wait-declaration.ts";
import { registerAnswerWaitTool } from "./answer-wait-tool.ts";
import { installLateReceiptWatch } from "./late-receipt-watch.ts";

/**
 * A subagent's half of tree messaging (ADR 0006; tickets 03, 04, 07 and 12),
 * in the child extension graph: its own record in the tree directory
 * (`tree-membership.ts`), the receiver of its own inbox, and
 * `subagent_message` to any member of its tree that both sides' rules allow:
 * its parent (the inbox in `PI_SUBAGENT_PARENT_INBOX`), its own children,
 * which the main extension in the same process publishes
 * (`message-family.ts`), and every other member the tree directory in
 * `PI_SUBAGENT_TREE_DIR` records. A question goes only to the parent
 * (`child-question.ts`; ticket 08); `outcome` records its "needs input"
 * outcome.
 *
 * The rules are the ones the child launched with (`PI_SUBAGENT_MESSAGE_TO`,
 * `PI_SUBAGENT_MESSAGE_FROM`); every member's launch-time rules are in its
 * record, so the tool checks both sides before it writes. A parent with no
 * record yet is known only by the agent its launch passed in
 * `PI_SUBAGENT_PARENT_AGENT`; its `message-from` is then checked by its intake
 * alone.
 *
 * The tool is not registered with `PI_SUBAGENT_DISABLE_MESSAGING=1` (which
 * also removes the receiver), with `message-to: none`, when `deny-tools`
 * removes it, in an `llm-as-a-verifier` attempt, in the timeout wrap-up run,
 * or when the child can reach nobody. It has no renderers, since they need
 * pi-tui, which this graph never loads: a child that also loads the main
 * extension gets them from its renderer resolver (`subagent-message-render.ts`).
 *
 * Waiting for an answer (ticket 14): a background child that can ask its
 * parent (`canAskParent`: its `message-to` reaches the parent and `deny-tools`
 * removes neither tool) also gets `subagent_wait_answer` (`answer-wait-tool.ts`);
 * an interactive auto-exit child ends its turn and stays open instead
 * (`answer-hold.ts`). The tool result of a live question
 * tells the model which way it waits.
 */

const MS_PER_SECOND = 1000;

/** How this child waits for the answer to a live question, as its tool result says it. */
function waitHint(env: NodeJS.ProcessEnv, waitTool: boolean, deadlineMs: number): string {
	const deadline = `at the reply deadline (${Math.round(deadlineMs / MS_PER_SECOND)} s after you asked)`;

	if (waitTool) {
		return `When you cannot go on without the answer, call ${SUBAGENT_WAIT_ANSWER_TOOL_NAME}: it returns when the answer arrives, and ${deadline} it ends your run as "needs input" with this question.`;
	}

	if (env.PI_SUBAGENT_SURFACE && env.PI_SUBAGENT_AUTO_EXIT === "1") {
		return `When you cannot go on without the answer, end your turn: this session stays open until the answer arrives and starts your next turn, and ${deadline} your run ends as "needs input" with this question.`;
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
): void {
	// Before the receiver: its intake reads the record this session start writes. The receiver reads the same directory.
	const directory = installChildTreeMembership(pi, env);
	const receiver = installMessageReceiver(pi, env);
	const sessionFile = env.PI_SUBAGENT_SESSION;

	if (env.PI_SUBAGENT_DISABLE_MESSAGING === "1" || !sessionFile || isVerifierAttemptSession(sessionFile)) return;

	// ADR 0006, item 7: the wrap-up run only reports.
	if (env[PI_SUBAGENT_TIMEOUT_WRAP_UP] === "1" || deniedTools.includes(SUBAGENT_MESSAGE_TOOL_NAME)) return;
	const { messageTo, messageFrom } = readOwnMessageRules(env);

	if (messageTo === "none") return;
	// The launch, resume and wrap-up set it; empty only when the launching parent named no inbox.
	const parentInbox = env.PI_SUBAGENT_PARENT_INBOX || undefined;
	// A child that may not spawn has the spawning tools denied (`applySpawnEnvVars` in src/launch/prep.ts).
	const spawns = !deniedTools.includes(SUBAGENT_TOOL_NAME);

	if (!parentInbox && !spawns) return;
	const name = env.PI_SUBAGENT_NAME || "subagent";
	const agent = env.PI_SUBAGENT_AGENT || "subagent";
	const ownInbox = inboxPathForSession(sessionFile);

	const self: TreeMember = {
		id: memberIdForInbox(ownInbox),
		aliases: [],
		name,
		agent: env.PI_SUBAGENT_AGENT || undefined,
		inbox: ownInbox,
		parentInbox,
		root: false,
		sessionFile,
		running: true,
		verifier: false,
		messageTo,
		messageFrom,
	};

	// A background child that can ask its parent waits in a tool call; an interactive child's pane stays open instead.
	const waitTool =
		!!parentInbox &&
		!env.PI_SUBAGENT_SURFACE &&
		canAskParent(messageTo, deniedTools, parentFactsFromAgent(launchedParentAgent(env)));

	// The parent's member in the tree, not only the process that launched this child (`parent-presence.ts`).
	const parentGone = launchedParentGone(env);

	if (waitTool) {
		registerAnswerWaitTool(pi, {
			outcome,
			deadlineMs,
			// The receiver exists whenever the tool does: both need the session file and messaging on.
			unreadWake: () => receiver?.unreadWake(),
			parentGone,
			reopenInbox: () => receiver?.reopenForWait(),
			declaration: answerWait,
		});
	}

	// For every child that can ask, whether it waits in the tool, keeps working, or holds its pane open.
	const lateReceipts = installLateReceiptWatch(pi, createLateReceiptCheck(outcome));
	const parent = parentInbox ? { inbox: parentInbox, agent: launchedParentAgent(env) } : undefined;

	const sources = (): TreeSources => ({
		directory,
		self,
		parent,
		children: spawns ? (messageFamily()?.children() ?? []) : [],
		alive: isPidAlive,
	});

	const ledger = createSendLedger(() => directory, self.id);

	registerSubagentMessageTool(pi, {
		self: `${name} (${agent})`,
		sender: { name, agent },
		ownInbox: () => ownInbox,
		messageTo,
		launchesChildren: spawns,
		reachesParent: parent !== undefined && ruleMatches(messageTo, parentFactsFromAgent(parent.agent)),
		ledger,
		resolveAddress: (to, _ctx, kind) =>
			resolveTreeRecipient({ sources: sources(), messageTo, lastNamed: ledger.lastNamed() }, to, kind),
		askParent: createAskParent(outcome, parentGone, waitHint(env, waitTool, deadlineMs), (ctx) =>
			lateReceipts.watch(ctx),
		),
	});
}
