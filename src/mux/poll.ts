import { existsSync, readFileSync } from "node:fs";
import { clearSubagentExitSidecar, getSubagentExitSidecarPath } from "../session/exit-sidecar.ts";
import { getInteractiveProcessFile } from "../session/interactive-process.ts";
import {
	isJsonObject,
	type JsonObject,
	type JsonValue,
	parseJson,
	readJsonNumber,
	readJsonObject,
	readJsonString,
} from "../session/session-json.ts";
import { isHerdrCoreTerminalMissing } from "./herdr-core.ts";
import { readScreenAsync } from "./io.ts";

/**
 * How many screen reads in a row may fail before the watch gives the child up. A read of a terminal that is still
 * there can fail once, as an `hc read` that hit its CLI timeout while a child Pi started; a read that says the
 * terminal is gone ends the watch at once.
 */
const MAX_CONSECUTIVE_READ_FAILURES = 3;

export interface PollResult {
	reason: "done" | "ping" | "sentinel" | "error";
	exitCode: number;
	outputTokens?: number;
	contextTokens?: number;
	contextWindow?: number;
	/** Set when the child's exit was owned by its context-warning policy. */
	completionReason?: "context-pressure" | "context-pressure-failure";
	ping?: { name: string; message: string };
	errorMessage?: string;
}

/**
 * Interpret an `.exit` sidecar payload. Centralized so both
 * consumeSubagentExitSignal and pollForExit decode the same way.
 */
function withDefinedTokens(obj: PollResult, tokens: number | undefined): PollResult {
	if (tokens !== undefined) {
		obj.outputTokens = tokens;
	}

	return obj;
}

function withDefinedContextUsage(
	obj: PollResult,
	contextTokens: number | undefined,
	contextWindow: number | undefined,
): PollResult {
	if (contextTokens !== undefined && contextWindow !== undefined) {
		obj.contextTokens = contextTokens;
		obj.contextWindow = contextWindow;
	}

	return obj;
}

function withDefinedCompletionReason(obj: PollResult, reason: JsonValue | undefined): PollResult {
	if (reason === "context-pressure") {
		obj.completionReason = "context-pressure";
	}

	if (reason === "context-pressure-failure") {
		obj.completionReason = "context-pressure-failure";
	}

	return obj;
}

/** The ping half of an `.exit` sidecar payload, before usage fields attach. */
function decodePingPayload(data: JsonObject): PollResult {
	return {
		reason: "ping" as const,
		exitCode: 0,
		ping: {
			name: readJsonString(data.name) ?? "subagent",
			message: readJsonString(data.message) ?? "",
		},
	};
}

/** The error half of an `.exit` sidecar payload, before usage fields attach. */
function decodeErrorPayload(data: JsonObject): PollResult {
	const reportedMessage = readJsonString(data.errorMessage);

	const errorMessage =
		reportedMessage !== undefined && reportedMessage.trim() !== ""
			? reportedMessage
			: "Subagent exited with stopReason=error (no errorMessage in sidecar).";

	return { reason: "error" as const, exitCode: 1, errorMessage };
}

/**
 * Interpret an `.exit` sidecar payload. Centralized so both
 * consumeSubagentExitSignal and pollForExit decode the same way.
 */
function interpretExitSidecar(data: JsonObject): PollResult {
	const tokens = readJsonNumber(data.outputTokens);
	const contextTokens = readJsonNumber(data.contextTokens);
	const contextWindow = readJsonNumber(data.contextWindow);

	const withUsage = (result: PollResult) =>
		withDefinedCompletionReason(
			withDefinedContextUsage(withDefinedTokens(result, tokens), contextTokens, contextWindow),
			data.completionReason,
		);

	if (data.type === "ping") return withUsage(decodePingPayload(data));

	if (data.type === "error") return withUsage(decodeErrorPayload(data));

	return withUsage({ reason: "done" as const, exitCode: 0 });
}

export const pollForExitTestApi = { interpretExitSidecar };

export function consumeSubagentExitSignal(sessionFile: string): PollResult | null {
	const exitFile = getSubagentExitSidecarPath(sessionFile);

	if (!existsSync(exitFile)) return null;

	try {
		const parsed = parseJson(readFileSync(exitFile, "utf8"));

		// Arrays count as payloads without a known type, so they read as done.
		if (!isJsonObject(parsed) && !Array.isArray(parsed)) return null;
		clearSubagentExitSidecar(sessionFile);

		return interpretExitSidecar(readJsonObject(parsed));
	} catch {
		return null;
	}
}

async function waitForNextPoll(interval: number, signal: AbortSignal) {
	await new Promise<void>((resolve, reject) => {
		if (signal.aborted) return reject(new Error("Aborted"));

		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, interval);

		function onAbort() {
			clearTimeout(timer);
			reject(new Error("Aborted"));
		}

		signal.addEventListener("abort", onAbort, { once: true });
	});
}

function hasErrorCode(error: Error, code: string): boolean {
	return "code" in error && error.code === code;
}

function readDoneSentinel(doneSentinelFile: string): PollResult | null {
	if (!existsSync(doneSentinelFile)) return null;
	let fileText: string;

	try {
		fileText = readFileSync(doneSentinelFile, "utf8");
	} catch (error) {
		if (error instanceof Error && hasErrorCode(error, "ENOENT")) return null;
		throw error;
	}

	const fileMatch = fileText.match(/__SUBAGENT_DONE_(\d+)__/);

	return fileMatch ? { reason: "sentinel", exitCode: parseInt(fileMatch[1], 10) } : null;
}

function readInteractiveProcessId(processIdFile: string): number | null {
	if (!existsSync(processIdFile)) return null;

	try {
		const pid = Number(readFileSync(processIdFile, "utf8").trim());

		return Number.isInteger(pid) && pid > 0 ? pid : null;
	} catch (error) {
		if (error instanceof Error && hasErrorCode(error, "ENOENT")) return null;
		throw error;
	}
}

function hasInteractiveProcessExited(doneSentinelFile: string): boolean {
	const processIdFile = getInteractiveProcessFile(doneSentinelFile);
	const pid = readInteractiveProcessId(processIdFile);

	if (pid === null) return false;

	try {
		process.kill(pid, 0);

		return false;
	} catch (error) {
		// Only ESRCH proves that the launcher is absent. Permission and unknown
		// probe failures leave the child supervised.
		if (!(error instanceof Error && hasErrorCode(error, "ESRCH"))) return false;

		// Normal launcher completion removes the marker before the shell publishes
		// its sentinel. Re-read it so that transition does not look abrupt.
		return readInteractiveProcessId(processIdFile) === pid;
	}
}

export async function pollForExit(
	surface: string,
	signal: AbortSignal,
	options: {
		interval: number;
		sessionFile?: string;
		doneSentinelFile?: string;
		onTick?: (elapsed: number) => void;
	},
): Promise<PollResult> {
	const start = Date.now();
	let readFailures = 0;

	while (true) {
		if (signal.aborted) {
			throw new Error("Aborted while waiting for subagent to finish");
		}

		if (options.sessionFile) {
			const exitSignal = consumeSubagentExitSignal(options.sessionFile);

			if (exitSignal) return exitSignal;
		}

		if (options.doneSentinelFile) {
			const sentinel = readDoneSentinel(options.doneSentinelFile);

			if (sentinel) return sentinel;

			if (hasInteractiveProcessExited(options.doneSentinelFile)) {
				return {
					reason: "error",
					exitCode: 1,
					errorMessage: "Interactive child process exited without a completion signal.",
				};
			}
		}

		try {
			// oxlint-disable-next-line no-await-in-loop -- each poll must observe the surface after the previous read finished; overlapping reads would race the child's output and the done-sentinel handling.
			const screen = await readScreenAsync(surface, 5);
			const match = screen.match(/__SUBAGENT_DONE_(\d+)__/);

			if (match) return { reason: "sentinel", exitCode: parseInt(match[1], 10) };
			readFailures = 0;
		} catch (error) {
			if (options.sessionFile) {
				const exitSignal = consumeSubagentExitSignal(options.sessionFile);

				if (exitSignal) return exitSignal;
			}

			if (options.doneSentinelFile) {
				const sentinel = readDoneSentinel(options.doneSentinelFile);

				if (sentinel) return sentinel;
			}

			readFailures += 1;
			const gone = error instanceof Error && isHerdrCoreTerminalMissing(error);

			if (gone || readFailures >= MAX_CONSECUTIVE_READ_FAILURES) {
				throw new Error("Failed to read subagent surface while polling for exit", { cause: error });
			}
		}

		const elapsed = Math.floor((Date.now() - start) / 1000);
		options.onTick?.(elapsed);
		// oxlint-disable-next-line no-await-in-loop -- the wait is the polling interval itself; the next iteration cannot start before it elapses or the abort signal rejects it.
		await waitForNextPoll(options.interval, signal);
	}
}
