import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { durableTurnEnabled } from "../child-run/durable-turn.ts";
import { isHeadlessLaunchSession } from "../launch/startup-invocation.ts";
import { parseSpawnEnv } from "../launch-contract/child-launch-env.ts";
import { isHerdrAppSetup } from "../mux.ts";
import { showSessionNotice, type Warn, warnOperator } from "../session/session-notice.ts";
import { EXEC_COMMAND_TOOL_NAME, SUBAGENT_MESSAGE_TOOL_NAME } from "../tools/tool-names.ts";
import { renderAgentListSection } from "./agent-list-prompt.ts";
import { getAgentListEntries } from "./agent-list.ts";
import { getEffectiveAgentDefinitions } from "../agents/definitions.ts";
import { noticeHiddenInteractiveAgents } from "./herdr-app-notice.ts";
import { registeredModelCheck } from "../agents/model-refs.ts";
import { trustedAgentProjectCwd } from "../agents/project-agent-trust.ts";
import { agentListInTranscript } from "../agents/roster-section.ts";

function renderRoster(pi: ExtensionAPI, ctx: ExtensionContext) {
	const trustedProjectCwd = trustedAgentProjectCwd(ctx);
	const { callerAgent, callerSpawnable } = parseSpawnEnv();

	const { entries, hiddenInteractive } = getAgentListEntries(ctx.cwd, trustedProjectCwd, {
		callerAgent,
		callerSpawnable,
		callerHasUI: ctx.hasUI,
	});

	noticeHiddenInteractiveAgents(ctx.sessionManager.getSessionId(), hiddenInteractive, (message) =>
		showSessionNotice(ctx, message, "warning", "herdr-app"),
	);

	if (
		entries.length === 0 &&
		!getEffectiveAgentDefinitions(ctx.cwd, { trustedProjectCwd }).some((agent) => agent.description?.trim())
	) {
		return undefined;
	}

	return renderAgentListSection(entries, {
		awaitAllLaunches: isHeadlessLaunchSession(ctx),
		awaitVerifierLaunches: durableTurnEnabled(ctx.mode),
		isKnownModel: registeredModelCheck(ctx.modelRegistry),
		messaging: pi.getActiveTools().includes(SUBAGENT_MESSAGE_TOOL_NAME),
		backgroundCommand: pi.getActiveTools().includes(EXEC_COMMAND_TOOL_NAME),
	});
}

export function createSessionRoster(pi: ExtensionAPI, warn: Warn) {
	const reportedFailures = new Set<string>();

	const reportFailure = (ctx: ExtensionContext, reason: string, outcome: string) => {
		if (reportedFailures.has(reason)) return;
		reportedFailures.add(reason);
		warnOperator(
			ctx,
			warn,
			`Could not build the agent list for the system prompt, so ${outcome}: ${reason}`,
			"agent-list",
		);
	};

	return (ctx: ExtensionContext) => {
		// WARNING: a throw here would make Pi discard the whole before_agent_start result, the orchestrator's forced prompt included.
		try {
			return renderRoster(pi, ctx);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);

			// WARNING: outside the Herdr app an earlier roster can name interactive agents this session must not offer.
			if (ctx.hasUI && !isHerdrAppSetup()) {
				reportFailure(ctx, reason, "the model gets no agent list");

				return undefined;
			}

			reportFailure(ctx, reason, "the model keeps its earlier list");

			return agentListInTranscript(ctx.sessionManager.buildSessionProjection().messages);
		}
	};
}
