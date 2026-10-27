import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type MessageAddress, messageFamily } from "../runtime/message-family.ts";
import { installMessageReceiver } from "../runtime/message-receiver.ts";
import { childFacts, launchedParentFacts, type MemberFacts, readOwnMessageRules } from "../runtime/message-rules.ts";
import { parentProcessGone } from "../runtime/parent-process.ts";
import { inboxPathForSession } from "../session/inbox.ts";
import { isVerifierAttemptSession } from "../session/verifier-attempt-marker.ts";
import { createAskParent } from "./child-question.ts";
import type { QuestionOutcome } from "./question-outcome.ts";
import { registerSubagentMessageTool } from "./subagent-message.ts";
import { PI_SUBAGENT_TIMEOUT_WRAP_UP } from "./timeout-reminders.ts";
import { SUBAGENT_MESSAGE_TOOL_NAME, SUBAGENT_TOOL_NAME, SUBAGENT_WAIT_ANSWER_TOOL_NAME } from "./tool-names.ts";
import { registerAnswerWaitTool } from "./answer-wait-tool.ts";

/**
 * A subagent's half of tree messaging (ADR 0006; tickets 03, 04 and 07), in
 * the child extension graph: the receiver of its own inbox, and
 * `subagent_message` to its parent (`to: "parent"`, the inbox in
 * `PI_SUBAGENT_PARENT_INBOX`) and, when it can spawn, to its own running
 * children, which the main extension in the same process publishes
 * (`message-family.ts`). A question goes only to the parent
 * (`child-question.ts`); `outcome` records its "needs input" outcome.
 *
 * The rules are the ones the child launched with (`PI_SUBAGENT_MESSAGE_TO`,
 * `PI_SUBAGENT_MESSAGE_FROM`). The tool checks the child's own
 * `message-to` against its parent, whose identity the launch passes in
 * `PI_SUBAGENT_PARENT_AGENT`; the parent's `message-from` is not passed, so
 * the parent's intake checks it. For its own children the tool checks both
 * sides, like the top-level session's tool.
 *
 * The tool is not registered with `PI_SUBAGENT_DISABLE_MESSAGING=1` (which
 * also removes the receiver), with `message-to: none`, when `deny-tools`
 * removes it, in an `llm-as-a-verifier` attempt, in the timeout wrap-up run,
 * or when the child can reach nobody. No renderers: they need pi-tui, which
 * this graph never loads.
 *
 * Waiting for an answer (ticket 14): a background child that can ask its
 * parent also gets `subagent_wait_answer` (`answer-wait-tool.ts`), unless
 * `deny-tools` removes it; an interactive auto-exit child ends its turn and
 * stays open instead (`answer-hold.ts`). The tool result of a live question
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

/** The address of the sender's parent; ADR 0006 names it `parent`. */
const PARENT_ADDRESS = "parent";

/** Where a child's tool can send, from its runtime's facts. */
interface ChildReach {
	parentInbox: string | undefined;
	/** The parent as this child sees it. */
	parent: MemberFacts;
	/** This child as its parent sees it. */
	self: MemberFacts;
	spawns: boolean;
}

function resolveAddress(to: string, reach: ChildReach): MessageAddress {
	const address = to.trim();

	if (address.toLowerCase() === PARENT_ADDRESS && reach.parentInbox) {
		return {
			recipient: { label: PARENT_ADDRESS, inbox: reach.parentInbox },
			relation: "parent",
			rules: { messageFrom: undefined, receiver: reach.parent, sender: reach.self },
		};
	}

	const family = reach.spawns ? messageFamily() : undefined;

	if (family) return family.resolveChild(address);
	const known = reach.parentInbox ? PARENT_ADDRESS : "nobody";

	return { refusal: `Refused: "${address}" is not a member you can reach. You can reach: ${known}.` };
}

export function installChildMessaging(
	pi: ExtensionAPI,
	env: NodeJS.ProcessEnv,
	deniedTools: readonly string[],
	outcome: QuestionOutcome,
	deadlineMs: number,
): void {
	installMessageReceiver(pi, env);
	const sessionFile = env.PI_SUBAGENT_SESSION;

	if (env.PI_SUBAGENT_DISABLE_MESSAGING === "1" || !sessionFile || isVerifierAttemptSession(sessionFile)) return;

	// ADR 0006, item 7: the wrap-up run only reports.
	if (env[PI_SUBAGENT_TIMEOUT_WRAP_UP] === "1" || deniedTools.includes(SUBAGENT_MESSAGE_TOOL_NAME)) return;
	const { messageTo } = readOwnMessageRules(env);

	if (messageTo === "none") return;
	// The launch, resume and wrap-up set it; empty only when the launching parent named no inbox.
	const parentInbox = env.PI_SUBAGENT_PARENT_INBOX || undefined;
	// A child that may not spawn has the spawning tools denied (`applySpawnEnvVars` in src/launch/prep.ts).
	const spawns = !deniedTools.includes(SUBAGENT_TOOL_NAME);

	if (!parentInbox && !spawns) return;
	const name = env.PI_SUBAGENT_NAME || "subagent";
	const agent = env.PI_SUBAGENT_AGENT || "subagent";
	const ownInbox = inboxPathForSession(sessionFile);

	const reach: ChildReach = {
		parentInbox,
		parent: launchedParentFacts(env),
		self: childFacts(env.PI_SUBAGENT_AGENT || undefined),
		spawns,
	};

	// A background child waits in a tool call; an interactive child's pane stays open instead.
	const waitTool = !!parentInbox && !env.PI_SUBAGENT_SURFACE && !deniedTools.includes(SUBAGENT_WAIT_ANSWER_TOOL_NAME);

	if (waitTool) registerAnswerWaitTool(pi, outcome, deadlineMs);

	registerSubagentMessageTool(pi, {
		self: `${name} (${agent})`,
		sender: { name, agent },
		ownInbox: () => ownInbox,
		messageTo,
		resolveAddress: (to) => resolveAddress(to, reach),
		askParent: createAskParent(outcome, () => parentProcessGone(env), waitHint(env, waitTool, deadlineMs)),
	});
}
