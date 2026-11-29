import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { OBSERVATION_CALL_BYTES, OBSERVATION_RUN_BYTES, startObservationTurn } from "../runtime/observation-ledger.ts";
import { installAttentionAlerts } from "../runtime/attention-alerts.ts";
import { installTaskScope } from "../runtime/task-scope.ts";
import { PI_SUBAGENT_DISABLE_OBSERVATION } from "../session/child-state-sidecar.ts";
import { MAX_CONTEXT_LINES, type StatusParams } from "./subagent-status-request.ts";
import type { StatusDetails } from "./subagent-status-display.ts";
import { renderStatusCall, renderStatusResult } from "./subagent-status-render.ts";
import { registerTranscriptExportCleanup } from "./subagent-transcript-export.ts";
import { SUBAGENT_STATUS_TOOL_NAME, SUBAGENT_TOOL_EXPOSURE, SUBAGENT_TOOL_NAME } from "./tool-names.ts";

const StatusSchema = Type.Object({
	who: Type.Optional(
		Type.String({
			description:
				"One member below you: a child, a grandchild or deeper, by id, tree path (root/lead/fixer) or unique name. Omit for one line per running member below you.",
		}),
	),
	steps: Type.Optional(
		Type.String({
			description:
				'With who: list steps of its history: "120-140", "-20" (the last 20) or "130-" (from 130 on). Excludes open.',
		}),
	),
	search: Type.Optional(
		Type.String({
			description:
				'With who: a JavaScript regular expression; "(?i)" first for any case. Alone or with steps it lists the matching steps of its session (abandoned branches included), never the log of a job; with open (a step or a job) it shows the matching lines.',
		}),
	),
	context: Type.Optional(
		Type.Integer({
			minimum: 0,
			maximum: MAX_CONTEXT_LINES,
			description: `With open and search: lines shown before and after each matching line, at most ${MAX_CONTEXT_LINES}.`,
		}),
	),
	open: Type.Optional(
		Type.String({
			description:
				'With who: one step number from a list or summary, such as "138", or "141.2" for a call inside a script, or a background job id from its summary, such as "j-3f2a". Shows that step, or that job\'s command and whole log, as one line-numbered document.',
		}),
	),
	cursor: Type.Optional(
		Type.String({ description: "With open: the cursor a previous result gave, to read on from there." }),
	),
	export: Type.Optional(
		Type.Boolean({
			description:
				"With who alone: write its transcript to a file and return the path and a reading guide, to hand a long read to a reader subagent.",
		}),
	),
});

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
	if (env[PI_SUBAGENT_DISABLE_OBSERVATION] === "1") return;

	if (!shouldRegister(SUBAGENT_TOOL_NAME) || !shouldRegister(SUBAGENT_STATUS_TOOL_NAME)) return;

	installTaskScope(pi, env);
	pi.on("agent_start", () => startObservationTurn());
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
		renderCall: (args, theme) => renderStatusCall(args, theme),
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
