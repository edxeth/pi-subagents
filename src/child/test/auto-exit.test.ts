import {
	endedAtToolUseBoundary,
	findLatestAssistantError,
	isOperatorInput,
	shouldDeferErrorForPiRecovery,
	shouldAutoExitOnAgentEnd,
	shouldRecoverProviderErrorMessage,
} from "../auto-exit.ts";
import { assert, describe, it } from "../../../test/support/index.ts";
import {
	assistantMessage,
	bashExecutionMessage,
	customMessage,
	toolResultMessage,
	userMessage,
} from "../../../test/support/agent-loop-messages.ts";

void describe("findLatestAssistantError", () => {
	void it("returns error info when last assistant has stopReason=error with errorMessage", () => {
		const messages = [
			assistantMessage("stop"),
			toolResultMessage(),
			assistantMessage("error", "Anthropic 529 Overloaded"),
		];

		assert.deepEqual(findLatestAssistantError(messages), {
			errorMessage: "Anthropic 529 Overloaded",
			isRetryable: true,
			recoveryKind: "provider",
			stopReason: "error",
		});
	});

	void it("returns null when the latest assistant completed normally", () => {
		const messages = [assistantMessage("error", "old failure"), userMessage(), assistantMessage("stop")];

		assert.equal(findLatestAssistantError(messages), null);
	});

	void it("returns null when the latest assistant was aborted", () => {
		const messages = [assistantMessage("aborted")];
		assert.equal(findLatestAssistantError(messages), null);
	});

	void it("falls back to a placeholder when stopReason=error has no errorMessage", () => {
		const messages = [assistantMessage("error")];
		const info = findLatestAssistantError(messages);
		assert.ok(info);
		assert.equal(info.stopReason, "error");
		assert.equal(info.isRetryable, false);
		assert.equal(info.recoveryKind, "none");
		assert.match(info.errorMessage, /stopReason=error/);
	});

	void it("stops scanning at the first assistant message (newest)", () => {
		const messages = [assistantMessage("error", "first"), assistantMessage("error", "second")];

		const info = findLatestAssistantError(messages);
		assert.ok(info);
		assert.equal(info.errorMessage, "second");
	});

	void it("returns null when messages is undefined or empty", () => {
		assert.equal(findLatestAssistantError(undefined), null);
		assert.equal(findLatestAssistantError([]), null);
	});

	void it("returns null when there are no assistant messages", () => {
		const messages = [userMessage(), toolResultMessage(), customMessage(), bashExecutionMessage()];

		assert.equal(findLatestAssistantError(messages), null);
	});

	void it("marks context overflow errors for Pi-native recovery only", () => {
		const messages = [assistantMessage("error", "Your input exceeds the context window of this model")];

		assert.deepEqual(findLatestAssistantError(messages), {
			errorMessage: "Your input exceeds the context window of this model",
			isRetryable: true,
			recoveryKind: "pi",
			stopReason: "error",
		});
	});
});

void describe("shouldRecoverProviderErrorMessage", () => {
	void it("recovers an unfamiliar HTTP 400 provider failure", () => {
		assert.equal(
			shouldRecoverProviderErrorMessage(
				'400: {"type":"invalid_request_error","message":"Error from provider: Upstream request failed: Invalid request: text content is empty"}',
			),
			true,
		);
	});

	void it("recovers an unfamiliar provider failure without an HTTP status", () => {
		assert.equal(shouldRecoverProviderErrorMessage("Provider adapter rejected the upstream response"), true);
	});

	void it("recognizes transient provider and transport failures", () => {
		assert.equal(shouldRecoverProviderErrorMessage("Connection error."), true);
		assert.equal(shouldRecoverProviderErrorMessage("HTTP 429 rate limit"), true);
		assert.equal(shouldRecoverProviderErrorMessage("service unavailable"), true);
		assert.equal(shouldRecoverProviderErrorMessage("stream ended before message_stop"), true);
		assert.equal(
			shouldRecoverProviderErrorMessage(
				"Codex error: An error occurred while processing your request. You can retry your request, or contact us through our help center at help.openai.com.",
			),
			true,
		);
	});

	void it("rejects permanent quota, billing, and auth failures", () => {
		assert.equal(shouldRecoverProviderErrorMessage("insufficient_quota"), false);
		assert.equal(shouldRecoverProviderErrorMessage("Monthly usage limit reached"), false);
		assert.equal(shouldRecoverProviderErrorMessage("invalid API key"), false);
		assert.equal(shouldRecoverProviderErrorMessage("invalid_api_key"), false);
		assert.equal(shouldRecoverProviderErrorMessage("Authentication failed"), false);
		assert.equal(shouldRecoverProviderErrorMessage("access token expired"), false);
		assert.equal(shouldRecoverProviderErrorMessage("HTTP 401 Unauthorized"), false);
		assert.equal(shouldRecoverProviderErrorMessage("403 forbidden"), false);
	});

	void it("rejects an explicitly missing model", () => {
		assert.equal(
			shouldRecoverProviderErrorMessage("The requested model does not exist or you do not have access to it"),
			false,
		);
		assert.equal(shouldRecoverProviderErrorMessage("Unknown Model, please check the model code."), false);
	});

	void it("rejects common permanent provider error formats", () => {
		const permanentErrors = [
			"No API key for provider: anthropic",
			"No API key provided for provider openai",
			"API key missing",
			"OpenAI: Incorrect API key provided: sk-...xyz",
			"Google: API key not valid. Please pass a valid API key.",
			"Anthropic: api_key_invalid",
			"Bedrock: AccessDeniedException: You don't have access to the model",
			"Token is invalid or has expired",
			"Cohere: invalid api token",
			"Anthropic: credit_balance_too_low",
			"model_not_found: The model `gpt-5` does not exist",
			"Account suspended",
			"Payment method required",
			"HTTP 404 Not Found",
			"HTTP 422 Unprocessable Entity",
			"content filter triggered",
		];

		for (const errorMessage of permanentErrors) {
			assert.equal(
				shouldRecoverProviderErrorMessage(errorMessage),
				false,
				`expected permanent failure: ${errorMessage}`,
			);
		}
	});

	void it("does not treat every balance-related transport failure as permanent", () => {
		assert.equal(shouldRecoverProviderErrorMessage("Available balance service temporarily unavailable"), true);
	});
});

void describe("shouldDeferErrorForPiRecovery", () => {
	void it("recognizes Pi context-overflow messages that should reach compaction", () => {
		assert.equal(
			shouldDeferErrorForPiRecovery(
				assistantMessage("error", "Requested token count exceeds the model's maximum context length of 131072 tokens"),
			),
			true,
		);
	});
});

void describe("isOperatorInput", () => {
	void it("treats interactive and rpc input as operator steering", () => {
		assert.equal(isOperatorInput("interactive"), true);
		assert.equal(isOperatorInput("rpc"), true);
		assert.equal(isOperatorInput(undefined), true);
	});

	void it("ignores extension-originated input so recovery nudges do not loop", () => {
		assert.equal(isOperatorInput("extension"), false);
	});
});

void describe("endedAtToolUseBoundary", () => {
	void it("reads the latest assistant message through trailing custom and bash-execution events", () => {
		const messages = [assistantMessage("stop"), assistantMessage("toolUse"), customMessage(), bashExecutionMessage()];

		assert.equal(endedAtToolUseBoundary(messages), true);
	});

	void it("is false when the latest assistant message finished normally", () => {
		assert.equal(endedAtToolUseBoundary([assistantMessage("toolUse"), assistantMessage("stop")]), false);
		assert.equal(endedAtToolUseBoundary([userMessage(), customMessage()]), false);
		assert.equal(endedAtToolUseBoundary(undefined), false);
	});
});

void describe("shouldAutoExitOnAgentEnd", () => {
	void it("is true without messages or without any assistant message", () => {
		assert.equal(shouldAutoExitOnAgentEnd(undefined), true);
		assert.equal(shouldAutoExitOnAgentEnd([]), true);
		assert.equal(shouldAutoExitOnAgentEnd([userMessage()]), true);
	});

	void it("is false only when the latest assistant message was aborted", () => {
		assert.equal(shouldAutoExitOnAgentEnd([assistantMessage("aborted")]), false);
		assert.equal(shouldAutoExitOnAgentEnd([assistantMessage("aborted"), toolResultMessage()]), false);
	});

	void it("is true when the latest assistant message finished, even with an error stop reason", () => {
		assert.equal(shouldAutoExitOnAgentEnd([assistantMessage("stop")]), true);
		assert.equal(shouldAutoExitOnAgentEnd([assistantMessage("error", "Provider unavailable")]), true);
	});
});
