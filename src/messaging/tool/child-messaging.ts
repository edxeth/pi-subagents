import { childMaySpawn, isInteractiveChild, launchedParent } from "../../launch-contract/child-launch-env.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { messageFamily } from "../message-family.ts";
import { installMessageReceiver } from "../message-receiver.ts";
import { canAskParent, parentFactsFromAgent, readOwnMessageRules, ruleReachesParent } from "../message-rules.ts";
import { installChildTreeMembership } from "../tree/tree-membership.ts";
import { installAskParent } from "../questions/child-question.ts";
import type { QuestionOutcome } from "../questions/question-outcome.ts";
import { installChildMessageRulesSection } from "./message-rules-section.ts";
import { registerOwnMessageTool } from "./own-message-tool.ts";
import { SUBAGENT_MESSAGE_TOOL_NAME } from "../../tools/tool-names.ts";
import type { AnswerWaits } from "../questions/answer-wait.ts";
import { registerAnswerWaitTool } from "../questions/answer-wait-tool.ts";

export function installChildMessaging(
	pi: ExtensionAPI,
	env: NodeJS.ProcessEnv,
	deniedTools: readonly string[],
	outcome: QuestionOutcome,
	waits: AnswerWaits,
) {
	const directory = installChildTreeMembership(pi, env);
	const receiver = installMessageReceiver(pi, env);

	if (!receiver) return { reachesParent: false };

	const { messageTo, messageFrom } = readOwnMessageRules(env);
	const parent = launchedParent(env);
	const spawns = childMaySpawn(deniedTools);

	const sends =
		!deniedTools.includes(SUBAGENT_MESSAGE_TOOL_NAME) && messageTo !== "none" && (parent !== undefined || spawns);

	if (sends || messageFrom !== "none") installChildMessageRulesSection(pi);

	if (!sends) return { reachesParent: false };

	const waitTool =
		parent !== undefined &&
		!isInteractiveChild(env) &&
		canAskParent(messageTo, deniedTools, parentFactsFromAgent(parent.agent));

	if (waitTool) {
		registerAnswerWaitTool(pi, {
			outcome,
			waits,
			unreadWake: () => receiver.unreadWake(),
			reopenInbox: () => receiver.reopenForWait(),
		});
	}

	registerOwnMessageTool(pi, env, {
		directory: () => directory,
		parent,
		launchesChildren: spawns,
		children: () => messageFamily()?.children() ?? [],
		parentGone: waits.parentGone,
		askParent: installAskParent(pi, { env, outcome, waits, waitTool }),
	});

	return { reachesParent: ruleReachesParent(messageTo, parent) };
}
