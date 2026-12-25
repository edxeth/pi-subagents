import { observationOff } from "../launch-contract/child-launch-env.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { OBSERVATION_CALL_BYTES, OBSERVATION_RUN_BYTES, startObservationRun } from "./observation-ledger.ts";
import { installAttentionAlerts } from "../alerts/attention-alerts.ts";
import { installTaskScope } from "./task-scope.ts";
import { type StatusParams, StatusSchema } from "./subagent-status-request.ts";
import type { StatusDetails } from "./subagent-status-display.ts";
import { renderStatusCall, renderStatusResult } from "./subagent-status-render.ts";
import { registerTranscriptExportCleanup } from "./subagent-transcript-export.ts";
import { SUBAGENT_STATUS_TOOL_NAME, SUBAGENT_TOOL_EXPOSURE, SUBAGENT_TOOL_NAME } from "../tools/tool-names.ts";

// WARNING: Pi runs a turn's tool calls in parallel; status calls run one at a time so two never spend the same remaining cap.
let queue: Promise<unknown> = Promise.resolve();

function aborted(signal: AbortSignal) {
	return new Promise<void>((resolve) => {
		if (signal.aborted) resolve();
		else signal.addEventListener("abort", () => resolve(), { once: true });
	});
}

// WARNING: a call aborted while it waits must not run, and every call must release its place, or one Escape stalls every later status call.
async function oneAtATime<T>(run: () => Promise<T>, signal: AbortSignal | undefined, cancelled: () => Promise<T>) {
	const before = queue;
	let release: (() => void) | undefined;

	const done = new Promise<void>((resolve) => {
		release = resolve;
	});

	queue = before.then(() => done);

	try {
		await (signal ? Promise.race([before, aborted(signal)]) : before);

		return signal?.aborted ? await cancelled() : await run();
	} finally {
		release?.();
	}
}

export function registerSubagentStatusTool(
	pi: ExtensionAPI,
	shouldRegister: (name: string) => boolean,
	env: NodeJS.ProcessEnv = process.env,
) {
	if (observationOff(env)) return;

	if (!shouldRegister(SUBAGENT_TOOL_NAME) || !shouldRegister(SUBAGENT_STATUS_TOOL_NAME)) return;

	installTaskScope(pi, env);
	pi.on("agent_start", () => startObservationRun());
	installAttentionAlerts(pi);
	registerTranscriptExportCleanup(pi);
	const lastNamed = new Map<string, string>();
	pi.on("session_start", () => lastNamed.clear());

	pi.registerTool<typeof StatusSchema, StatusDetails | undefined>({
		name: SUBAGENT_STATUS_TOOL_NAME,
		label: "Subagent Status",
		exposure: SUBAGENT_TOOL_EXPOSURE,
		description:
			"See where your running subagents are without asking them. One view per call: the roster of members below you (no arguments), " +
			"one member's summary (who), a list of its steps (who with steps and/or search), or one step or background job opened in full (who with open, then cursor or search). " +
			`Each call returns at most ${OBSERVATION_CALL_BYTES / 1024} KB, and ${OBSERVATION_RUN_BYTES / 1024} KB per run of yours. ` +
			"Their results still arrive by themselves; do not poll. Output shows tool arguments and outputs, which can contain secrets.",
		promptSnippet: "See where your running subagents are, without asking them.",
		parameters: StatusSchema,
		renderCall: renderStatusCall,
		renderResult: (result, options, theme, context) => renderStatusResult(result, options, theme, context),
		execute(_toolCallId, params: StatusParams, signal, _onUpdate, ctx) {
			const observer = {
				cwd: ctx.cwd,
				sessionId: ctx.sessionManager.getSessionId(),
				sessionFile: ctx.sessionManager.getSessionFile() ?? undefined,
			};

			return oneAtATime(
				async () => {
					const { observe } = await import("./subagent-status-views.ts");

					return observe(params, observer, env, lastNamed, signal);
				},
				signal,
				async () => {
					const { cancelledResult } = await import("./subagent-status-views.ts");

					return cancelledResult(params);
				},
			);
		},
	});
}
