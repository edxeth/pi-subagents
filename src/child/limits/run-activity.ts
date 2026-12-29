import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { contentBlocks } from "../../session/content-blocks.ts";
import { isJsonObject, type JsonValue } from "../../session/session-json.ts";
import { cutChars } from "../../text/cut-text.ts";
import type { ChildLimitsState, TrackedCall } from "./limits-state.ts";

const ARGS_CHARS = 2048;

const LIMITS_OF_OUTPUT_ALONE = 3;

export const SILENT_REQUESTS_WITH_SIGNS = 3;

export interface RunActivityDeps {
	now: () => number;
	idleLimitMs: number | undefined;
	onActivity: () => void;
}

// WARNING: a script publishes an empty update at each of its steps; only text is output.
function hasText(partialResult: JsonValue | undefined) {
	if (!isJsonObject(partialResult)) return false;

	return contentBlocks(partialResult.content).some((block) => block.type === "text" && block.text !== "");
}

// WARNING: output that arrives while something else already restarted the clock costs almost nothing: only the time output alone bridged is counted (ADR 0012).
export function creditOutput(state: ChildLimitsState, call: TrackedCall, now: number, idleLimitMs: number) {
	const left = LIMITS_OF_OUTPUT_ALONE * idleLimitMs - call.outputCreditMs;
	const credited = Math.min(left, Math.max(0, now - state.clockFrom));

	if (left <= 0) return false;
	call.outputCreditMs += credited;
	state.clockFrom += credited;

	return true;
}

function phaseAfter(message: AssistantMessage) {
	return message.content.some((block) => block.type === "toolCall") ? "tools" : "idle";
}

// WARNING: the run as its own process sees it, without the state file: limits also work with observation and messaging turned off.
export function trackRunActivity(pi: ExtensionAPI, state: ChildLimitsState, deps: RunActivityDeps) {
	const restart = () => {
		state.clockFrom = deps.now();
		deps.onActivity();
	};

	const requestStarts = () => {
		state.phase = "waiting-model";
		state.requestQuietSince = deps.now();
		restart();
	};

	pi.on("agent_start", () => {
		state.inRun = true;
		state.inLoop = true;
		state.calls.clear();
		requestStarts();
	});

	pi.on("turn_start", requestStarts);

	pi.on("message_start", (event) => {
		if (event.message.role !== "assistant") return;
		state.phase = "streaming";
		state.requestQuietSince = deps.now();
		restart();
	});

	pi.on("message_update", () => {
		state.requestQuietSince = deps.now();
		restart();
	});

	pi.on("message_end", ({ message }) => {
		if (message.role !== "assistant") return;
		state.phase = phaseAfter(message);

		if (message.stopReason === "aborted") return;

		if (state.silentRequests >= SILENT_REQUESTS_WITH_SIGNS) state.signsWithheld = false;
		state.silentRequests = 0;
		restart();
	});

	pi.on("tool_execution_start", (event) => {
		state.phase = "tools";
		state.calls.set(event.toolCallId, {
			name: event.toolName,
			args: cutChars(JSON.stringify(event.args ?? {}), ARGS_CHARS),
			startedAt: deps.now(),
			parentId: event.parentToolCallId,
			outputCreditMs: 0,
		});
		restart();
	});

	pi.on("tool_execution_update", (event) => {
		const call = state.calls.get(event.toolCallId);

		if (!call || !hasText(event.partialResult)) return;
		const now = deps.now();

		call.outputAt = now;

		if (deps.idleLimitMs !== undefined && creditOutput(state, call, now, deps.idleLimitMs)) deps.onActivity();
	});

	pi.on("tool_execution_end", (event) => {
		state.calls.delete(event.toolCallId);
		restart();
	});

	pi.on("agent_end", () => {
		state.inLoop = false;
		state.calls.clear();
		state.phase = "idle";
	});

	pi.on("session_before_compact", () => {
		state.phase = "compacting";
	});

	const endCompaction = () => {
		if (state.inLoop) requestStarts();
		else state.phase = "idle";
	};

	pi.on("session_compact", endCompaction);
	pi.on("session_compact_failed", endCompaction);

	pi.on("ui_prompt_start", () => {
		state.promptOpen = true;
	});

	pi.on("ui_prompt_end", () => {
		state.promptOpen = false;
		restart();
	});
}
