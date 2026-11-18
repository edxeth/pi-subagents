import { type AssistantMessage, isContextOverflow } from "@earendil-works/pi-ai";
import type { InputSource, SessionMessageEntry } from "@earendil-works/pi-coding-agent";

export type AgentLoopMessage = SessionMessageEntry["message"];

type SubagentErrorRecoveryKind = "none" | "provider" | "pi";

export interface SubagentErrorInfo {
	errorMessage: string;
	isRetryable: boolean;
	recoveryKind: SubagentErrorRecoveryKind;
	stopReason: "error";
}

const PERMANENT_PROVIDER_ERROR_PATTERNS = [
	/\busage limit\b|\binsufficient quota\b|\bout of budget\b|\bquota exceeded\b|\bcredit balance too low\b|\binsufficient(?: available)? balance\b|\bavailable balance (?:is )?(?:too low|zero|exhausted)\b|\bbilling\b|\bpayment method required\b|\baccount suspended\b/,
	/\bno api key\b|\bapi (?:key|token) (?:is )?(?:invalid|incorrect|expired|not valid|missing|required)\b|\b(?:invalid|incorrect|expired|missing) api (?:key|token)\b|\btoken (?:is )?(?:invalid|expired)\b|\bauth(?:entication|orization) (?:failed|failure|error|required)\b|\bunauthorized\b|\bforbidden\b|\baccess denied(?: exception)?\b|\baccessdeniedexception\b|\bdon t have access\b|\b(?:401|403)\b/,
	/\bmodel not found\b|\bunknown model\b|\bmodel\b.{0,100}\bdoes not exist\b/,
	/\bhttp (?:404|422)\b|\b404 not found\b|\b422 unprocessable entity\b|\bcontent filter\b|\bsafety filter\b|\bmoderation (?:blocked|failed|rejected|triggered)\b/,
] as const;

function normalizeProviderErrorMessage(errorMessage: string) {
	return errorMessage
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")
		.trim()
		.replace(/\s+/g, " ");
}

export function shouldRecoverProviderErrorMessage(errorMessage: string) {
	const normalized = normalizeProviderErrorMessage(errorMessage);

	return !PERMANENT_PROVIDER_ERROR_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function shouldDeferErrorForPiRecovery(message: AssistantMessage) {
	return isContextOverflow(message);
}

function resolveSubagentErrorRecoveryKind(msg: AssistantMessage, raw: string) {
	if (raw && shouldDeferErrorForPiRecovery(msg)) return "pi" satisfies SubagentErrorRecoveryKind;

	if (raw && shouldRecoverProviderErrorMessage(raw)) return "provider" satisfies SubagentErrorRecoveryKind;

	return "none" satisfies SubagentErrorRecoveryKind;
}

export function findLatestAssistantError(messages: readonly AgentLoopMessage[] | undefined) {
	if (!messages) return null;

	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];

		if (msg.role !== "assistant") continue;

		if (msg.stopReason !== "error") return null;
		const raw = msg.errorMessage?.trim() ?? "";
		const errorMessage = raw || "Subagent agent loop ended with stopReason=error (no errorMessage field).";
		const recoveryKind = resolveSubagentErrorRecoveryKind(msg, raw);

		return {
			errorMessage,
			isRetryable: recoveryKind !== "none",
			recoveryKind,
			stopReason: "error",
		} satisfies SubagentErrorInfo | null;
	}

	return null;
}

export type InputStreamingBehavior = "steer" | "followUp" | undefined;

export function shouldMarkUserTookOver(agentStarted: boolean, streamingBehavior?: InputStreamingBehavior) {
	return agentStarted || streamingBehavior === "steer" || streamingBehavior === "followUp";
}

export function isOperatorInput(source: InputSource | undefined) {
	return source !== "extension";
}

export function endedAtToolUseBoundary(messages: readonly AgentLoopMessage[] | undefined) {
	if (!messages) return false;

	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];

		if (message.role !== "assistant") continue;

		return message.stopReason.replace(/[-_]/g, "").toLowerCase() === "tooluse";
	}

	return false;
}

export function shouldAutoExitOnAgentEnd(messages: readonly AgentLoopMessage[] | undefined) {
	if (messages) {
		for (let i = messages.length - 1; i >= 0; i--) {
			const msg = messages[i];

			if (msg.role === "assistant") {
				return msg.stopReason !== "aborted";
			}
		}
	}

	return true;
}
