import { type AssistantMessage, isContextOverflow } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { type ExitSignal, requestShutdown, type RunError } from "./exit-signal.ts";
import { type CompactionAbortTakeover, installPiNativeRecovery } from "./pi-native-recovery.ts";
import { ProviderErrorRecoveryController, resolveProviderRecoveryDelaysMs } from "./provider-error-recovery.ts";

export type AgentLoopMessage = SessionMessageEntry["message"];

export interface SubagentErrorInfo extends RunError {
	recoveryKind: "none" | "provider" | "pi";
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

function recoveryKindOf(message: AssistantMessage, raw: string) {
	if (!raw) return "none";

	if (shouldDeferErrorForPiRecovery(message)) return "pi";

	return shouldRecoverProviderErrorMessage(raw) ? "provider" : "none";
}

export function lastAssistantMessage(messages: readonly AgentLoopMessage[] | undefined) {
	return messages?.findLast((message) => message.role === "assistant");
}

export function findLatestAssistantError(messages: readonly AgentLoopMessage[] | undefined) {
	const message = lastAssistantMessage(messages);

	if (message?.stopReason !== "error") return null;
	const raw = message.errorMessage?.trim() ?? "";

	return {
		errorMessage: raw || "Subagent agent loop ended with stopReason=error (no errorMessage field).",
		recoveryKind: recoveryKindOf(message, raw),
		stopReason: "error",
	} satisfies SubagentErrorInfo;
}

const RECOVERY_STATUS_KEY = "pi-subagent-recovery";

export interface RunErrorRecovery {
	recover(error: SubagentErrorInfo, ctx: ExtensionContext, takeOverAbortedCompaction: CompactionAbortTakeover): void;
	cancel(resetFailures?: boolean): void;
	settle(unresolved: SubagentErrorInfo | null, resetFailures?: boolean): void;
	unresolvedError(): SubagentErrorInfo | null;
}

export function installRunErrorRecovery(pi: ExtensionAPI, exitSignal: ExitSignal, isInteractive: boolean) {
	let unresolved: SubagentErrorInfo | null = null;
	const piNative = installPiNativeRecovery(pi, exitSignal.fail);

	const provider = new ProviderErrorRecoveryController(
		{
			sendUserMessage: (message) => pi.sendUserMessage(message),
			fail: exitSignal.fail,
			showCountdown: isInteractive ? (ctx, message) => ctx.ui.setStatus(RECOVERY_STATUS_KEY, message) : undefined,
		},
		resolveProviderRecoveryDelaysMs(),
	);

	function cancel(resetFailures = false) {
		provider.cancelPendingRecovery(resetFailures);
		piNative.cancel();
	}

	return {
		recover(error, ctx, takeOverAbortedCompaction) {
			unresolved = error;
			cancel();

			// WARNING: no nudge on an overflow: ctx.isIdle() turns true during Pi's compaction and the nudge races its compact-and-retry.
			if (error.recoveryKind === "pi") piNative.defer(error, ctx, takeOverAbortedCompaction);
			else if (error.recoveryKind === "provider") provider.handleProviderError(error, ctx);
			else requestShutdown(ctx);
		},
		cancel,
		settle(error, resetFailures) {
			unresolved = error;
			cancel(resetFailures);
		},
		unresolvedError: () => unresolved,
	} satisfies RunErrorRecovery;
}
