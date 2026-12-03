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

const MAX_CONSECUTIVE_READ_FAILURES = 3;

export interface PollResult {
	reason: "done" | "ping" | "sentinel" | "error";
	exitCode: number;
	outputTokens?: number;
	contextTokens?: number;
	contextWindow?: number;
	completionReason?: "context-pressure" | "context-pressure-failure";
	ping?: { name: string; message: string };
	errorMessage?: string;
}

function sentinelResult(exitCode: number) {
	const result: PollResult = { reason: "sentinel", exitCode };

	return result;
}

function withDefinedTokens(obj: PollResult, tokens: number | undefined) {
	if (tokens !== undefined) {
		obj.outputTokens = tokens;
	}

	return obj;
}

function withDefinedContextUsage(
	obj: PollResult,
	contextTokens: number | undefined,
	contextWindow: number | undefined,
) {
	if (contextTokens !== undefined && contextWindow !== undefined) {
		obj.contextTokens = contextTokens;
		obj.contextWindow = contextWindow;
	}

	return obj;
}

function withDefinedCompletionReason(obj: PollResult, reason: JsonValue | undefined) {
	if (reason === "context-pressure") {
		obj.completionReason = "context-pressure";
	}

	if (reason === "context-pressure-failure") {
		obj.completionReason = "context-pressure-failure";
	}

	return obj;
}

function decodePingPayload(data: JsonObject) {
	return {
		reason: "ping" as const,
		exitCode: 0,
		ping: {
			name: readJsonString(data.name) ?? "subagent",
			message: readJsonString(data.message) ?? "",
		},
	};
}

function decodeErrorPayload(data: JsonObject) {
	const reportedMessage = readJsonString(data.errorMessage);

	const errorMessage =
		reportedMessage !== undefined && reportedMessage.trim() !== ""
			? reportedMessage
			: "Subagent exited with stopReason=error (no errorMessage in sidecar).";

	return { reason: "error" as const, exitCode: 1, errorMessage };
}

function interpretExitSidecar(data: JsonObject) {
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

export function readSubagentExitSignal(sessionFile: string) {
	const exitFile = getSubagentExitSidecarPath(sessionFile);

	if (!existsSync(exitFile)) return null;

	try {
		const parsed = parseJson(readFileSync(exitFile, "utf8"));

		if (!isJsonObject(parsed) && !Array.isArray(parsed)) return null;

		return interpretExitSidecar(readJsonObject(parsed));
	} catch {
		return null;
	}
}

// WARNING: never throws: exit listeners call this, and a throw there crashes the parent. The verdict counts even when its record stays.
export function discardConsumedExitRecord(sessionFile: string) {
	try {
		clearSubagentExitSidecar(sessionFile);
	} catch (error) {
		console.error(
			`[pi-subagents] removing the consumed exit record ${getSubagentExitSidecarPath(sessionFile)} failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export function consumeSubagentExitSignal(sessionFile: string) {
	const exitSignal = readSubagentExitSignal(sessionFile);

	if (exitSignal) discardConsumedExitRecord(sessionFile);

	return exitSignal;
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

function abortedError() {
	return new Error("Aborted while waiting for subagent to finish");
}

function hasErrorCode(error: Error, code: string) {
	return "code" in error && error.code === code;
}

export function readDoneSentinel(doneSentinelFile: string) {
	if (!existsSync(doneSentinelFile)) return null;
	let fileText: string;

	try {
		fileText = readFileSync(doneSentinelFile, "utf8");
	} catch (error) {
		if (error instanceof Error && hasErrorCode(error, "ENOENT")) return null;
		throw error;
	}

	const fileMatch = fileText.match(/__SUBAGENT_DONE_(\d+)__/);

	return fileMatch ? sentinelResult(parseInt(fileMatch[1], 10)) : null;
}

export interface PollProbes {
	fileExists(path: string): boolean;
	probeProcess(pid: number): void;
}

const SYSTEM_PROBES: PollProbes = {
	fileExists: existsSync,
	probeProcess: (pid) => process.kill(pid, 0),
};

function readInteractiveProcessId(processIdFile: string, probes: PollProbes) {
	if (!probes.fileExists(processIdFile)) return null;

	try {
		const pid = Number(readFileSync(processIdFile, "utf8").trim());

		return Number.isInteger(pid) && pid > 0 ? pid : null;
	} catch (error) {
		if (error instanceof Error && hasErrorCode(error, "ENOENT")) return null;
		throw error;
	}
}

function hasInteractiveProcessExited(doneSentinelFile: string, probes: PollProbes) {
	const processIdFile = getInteractiveProcessFile(doneSentinelFile);
	const pid = readInteractiveProcessId(processIdFile, probes);

	if (pid === null) return false;

	try {
		probes.probeProcess(pid);

		return false;
	} catch (error) {
		if (!(error instanceof Error && hasErrorCode(error, "ESRCH"))) return false;
		const markerOutlivedProcess = readInteractiveProcessId(processIdFile, probes) === pid;

		return markerOutlivedProcess;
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
		probes?: Partial<PollProbes>;
		readOutcome?: () => PollResult | null;
	},
) {
	const readRecordedOutcome = () => {
		if (options.readOutcome) return options.readOutcome();

		const exitSignal = options.sessionFile ? consumeSubagentExitSignal(options.sessionFile) : null;

		return exitSignal ?? (options.doneSentinelFile ? readDoneSentinel(options.doneSentinelFile) : null);
	};

	const start = Date.now();
	const probes = { ...SYSTEM_PROBES, ...options.probes };
	let readFailures = 0;

	while (true) {
		if (signal.aborted) throw abortedError();

		const recorded = readRecordedOutcome();

		if (recorded) return recorded;

		if (options.doneSentinelFile) {
			if (hasInteractiveProcessExited(options.doneSentinelFile, probes)) {
				return {
					reason: "error",
					exitCode: 1,
					errorMessage: "Interactive child process exited without a completion signal.",
				} satisfies PollResult;
			}
		}

		let screen: string | undefined;
		let readError: unknown;

		try {
			// oxlint-disable-next-line no-await-in-loop -- each poll must observe the surface after the previous read finished; overlapping reads would race the child's output and the done-sentinel handling.
			screen = await readScreenAsync(surface, 5);
		} catch (error) {
			readError = error;
		}

		// WARNING: a read that outlived its watch must not consume a record, tick a deadline or report a result.
		if (signal.aborted) throw abortedError();

		if (screen !== undefined) {
			const match = screen.match(/__SUBAGENT_DONE_(\d+)__/);

			if (match) return sentinelResult(parseInt(match[1], 10));
			readFailures = 0;
		} else {
			const error = readError;
			const recordedAfterFailure = readRecordedOutcome();

			if (recordedAfterFailure) return recordedAfterFailure;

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
