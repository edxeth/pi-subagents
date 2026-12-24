import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { endChildInput } from "../../launch/process/child-input.ts";
import { parseJson, readJsonObject, readJsonString, type JsonValue } from "../../session/session-json.ts";
import {
	assertProbeRequest,
	assertSelectRequest,
	buildProbePayload,
	buildSelectPayload,
	readVerifierBridgeErrorKind,
	validatePreviewResponse,
	validateProbeResponse,
	validateSelectResponse,
	VerifierBridgeError,
	type VerifierBridgeErrorKind,
	type VerifierProbeRequest,
	type VerifierRunnerPayload,
	type VerifierSelectRequest,
} from "./bridge-contract.ts";
import { ensureVerifierRuntime, RUNNER_SCRIPT_PATH, VerifierRuntimeError } from "./venv.ts";

const VERIFIER_INTERFACE_VARS = [
	"OPENAI_BASE_URL",
	"OPENAI_API_KEY",
	"DEEPSEEK_API_KEY",
	"VERTEX_API_KEY",
	"DEEPSEEK_EFFORT",
	"DEEPSEEK_MAX_TOKENS",
] as const;

export function verifierBridgeBaseEnv(base: NodeJS.ProcessEnv = process.env) {
	const env = { ...base };

	for (const name of VERIFIER_INTERFACE_VARS) delete env[name];

	return env;
}

const RUNNER_EXIT_CODES = {
	ok: 0,
	malformed: 2,
	credentials: 3,
	verifier: 4,
	halt: 5,
	criteria: 22,
	capability: 6,
} as const;

export function defaultVerifierCachePath(runDir: string) {
	return join(runDir, "cache.json");
}

export interface RunBridgeOptions {
	python?: string;
	cwd?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	baseEnv?: NodeJS.ProcessEnv;
}

const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;

const STDOUT_CAP = 4 * 1024 * 1024;

const STDERR_TAIL = 64 * 1024;

interface RawOutcome {
	response: JsonValue;
	parseError: string | null;
	exitCode: number | null;
	signalName: string | null;
	processError: string | null;
	stderrTail: string;
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals) {
	if (child.pid == null) return;

	try {
		process.kill(-child.pid, signal);
	} catch {
		try {
			child.kill(signal);
		} catch {}
	}
}

function resolveRunnerPython(options: RunBridgeOptions) {
	if (options.python) return options.python;

	try {
		return ensureVerifierRuntime().python;
	} catch (error) {
		if (error instanceof VerifierRuntimeError) {
			throw new VerifierBridgeError("runtime", error.message, { detail: { repairSteps: error.repairSteps } });
		}

		throw error;
	}
}

function launchRunnerProcess(python: string, request: VerifierRunnerPayload, options: RunBridgeOptions) {
	try {
		return spawn(python, [RUNNER_SCRIPT_PATH], {
			stdio: ["pipe", "pipe", "pipe"],
			env: verifierBridgeBaseEnv(options.baseEnv ?? process.env),
			cwd: options.cwd,
			detached: true,
		});
	} catch (error) {
		throw new VerifierBridgeError(
			"spawn",
			`failed to start the verifier bridge (${python}): ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

function throwForKill(killedReason: "timeout" | "cancelled" | null, timeoutMs: number, stderrTail: string) {
	if (killedReason === "timeout") {
		throw new VerifierBridgeError("timeout", `verifier bridge exceeded its ${timeoutMs}ms deadline and was killed`, {
			stderrTail,
		});
	}

	if (killedReason === "cancelled") {
		throw new VerifierBridgeError("cancelled", "verifier bridge was cancelled; the process group was killed", {
			stderrTail,
		});
	}
}

interface ParsedRunnerStdout {
	response: JsonValue;
	parseError: string | null;
}

function parseRunnerStdout(stdout: string, stdoutCapped: boolean) {
	const lines = stdout.split(/\r?\n/).filter((line) => line.trim().length > 0);

	if (lines.length === 1 && !stdoutCapped) {
		try {
			return { response: parseJson(lines[0]), parseError: null } satisfies ParsedRunnerStdout;
		} catch (error) {
			return {
				response: null,
				parseError: `stdout was not one JSON line: ${error instanceof Error ? error.message : String(error)}`,
			} satisfies ParsedRunnerStdout;
		}
	}

	return {
		response: null,
		parseError: stdoutCapped
			? "stdout exceeded the protocol cap"
			: `expected exactly one NDJSON response line, got ${lines.length}`,
	} satisfies ParsedRunnerStdout;
}

async function runRunnerProcess(request: VerifierRunnerPayload, options: RunBridgeOptions) {
	const python = resolveRunnerPython(options);
	const child = launchRunnerProcess(python, request, options);

	let stdout = "";
	let stderr = "";
	let stdoutCapped = false;
	const exitWaiters: Array<() => void> = [];
	let exited = false;
	let exitCode: number | null = null;
	let signalName: string | null = null;
	let killedReason: "timeout" | "cancelled" | null = null;
	let killTimer: NodeJS.Timeout | null = null;
	const processErrors: string[] = [];

	child.stdout?.on("data", (chunk: Buffer) => {
		if (stdout.length < STDOUT_CAP) stdout += chunk.toString("utf8");
		else stdoutCapped = true;
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		stderr = (stderr + chunk.toString("utf8")).slice(-STDERR_TAIL * 2);
	});
	child.on("error", (error) => {
		processErrors.push(error.message);
	});
	child.on("close", (code, signal) => {
		exited = true;
		exitCode = code;
		signalName = signal;

		for (const notify of exitWaiters.splice(0)) notify();
	});

	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

	const timer = setTimeout(() => {
		killedReason = "timeout";
		killProcessGroup(child, "SIGTERM");
		killTimer = setTimeout(() => killProcessGroup(child, "SIGKILL"), 5000);
	}, timeoutMs);

	const onAbort = () => {
		if (killedReason) return;
		killedReason = "cancelled";
		killProcessGroup(child, "SIGTERM");
		killTimer = setTimeout(() => killProcessGroup(child, "SIGKILL"), 5000);
	};

	options.signal?.addEventListener("abort", onAbort, { once: true });

	endChildInput(child.stdin, `${JSON.stringify(request)}\n`);

	if (!exited) {
		await new Promise<void>((resolve) => {
			exitWaiters.push(resolve);

			if (exited) resolve();
		});
	}

	clearTimeout(timer);

	if (killTimer) clearTimeout(killTimer);
	options.signal?.removeEventListener("abort", onAbort);

	throwForKill(killedReason, timeoutMs, stderr.slice(-STDERR_TAIL));

	const processError = processErrors.at(-1);

	if (processError) {
		throw new VerifierBridgeError("spawn", `verifier bridge process failed to start (${python}): ${processError}`);
	}

	const { response, parseError } = parseRunnerStdout(stdout, stdoutCapped);

	return {
		response,
		parseError,
		exitCode,
		signalName,
		processError: processError ?? null,
		stderrTail: stderr.slice(-STDERR_TAIL),
	} satisfies RawOutcome;
}

function bridgeErrorFor(outcome: RawOutcome, fallbackKind: VerifierBridgeErrorKind, context: string) {
	const response = readJsonObject(outcome.response);
	const error = readJsonObject(response.error);
	const reportedKind = readJsonString(error.kind);
	const kind = reportedKind === undefined ? undefined : readVerifierBridgeErrorKind(reportedKind);

	if (response.ok === false && kind !== undefined) {
		return new VerifierBridgeError(kind, readJsonString(error.message) ?? "(no message)", {
			exitCode: outcome.exitCode,
			stderrTail: outcome.stderrTail,
		});
	}

	const detail = outcome.parseError ? { protocol: outcome.parseError } : undefined;
	const suffix = outcome.stderrTail ? `\nstderr tail:\n${outcome.stderrTail}` : "";
	const signal = outcome.signalName ? ` (signal ${outcome.signalName})` : "";

	return new VerifierBridgeError(
		fallbackKind,
		`${context}: bridge exited with code ${String(outcome.exitCode)}${signal}${suffix}`,
		{
			exitCode: outcome.exitCode,
			detail,
			stderrTail: outcome.stderrTail,
		},
	);
}

function codeToKind(code: number | null) {
	switch (code) {
		case RUNNER_EXIT_CODES.malformed:
			return "malformed-request";
		case RUNNER_EXIT_CODES.credentials:
			return "credentials";
		case RUNNER_EXIT_CODES.criteria:
			return "criteria";
		case RUNNER_EXIT_CODES.halt:
		case RUNNER_EXIT_CODES.verifier:
		default:
			return "verifier-error";
		case RUNNER_EXIT_CODES.capability:
			return "capability";
	}
}

export async function runVerifierSelect(request: VerifierSelectRequest, options: RunBridgeOptions = {}) {
	assertSelectRequest(request);
	const outcome = await runRunnerProcess(buildSelectPayload(request), options);

	if (readJsonObject(outcome.response).ok === true && outcome.exitCode === 0) {
		return validateSelectResponse(outcome.response, request.candidates.length);
	}

	throw bridgeErrorFor(outcome, codeToKind(outcome.exitCode), "verifier select failed");
}

export async function previewVerifierCriteria(criteriaPath: string, options: RunBridgeOptions = {}) {
	if (!criteriaPath?.trim()) {
		throw new VerifierBridgeError("malformed-request", "criteriaPath must be a non-empty string");
	}

	const outcome = await runRunnerProcess({ kind: "preview", criteriaPath }, options);
	const preview = outcome.exitCode === 0 ? validatePreviewResponse(outcome.response) : undefined;

	if (preview) return preview;

	throw bridgeErrorFor(outcome, codeToKind(outcome.exitCode), "criteria preview failed");
}

export async function runVerifierProbe(request: VerifierProbeRequest, options: RunBridgeOptions = {}) {
	assertProbeRequest(request);

	const outcome = await runRunnerProcess(buildProbePayload(request), options);

	if (readJsonObject(outcome.response).ok === true && outcome.exitCode === 0) {
		return validateProbeResponse(outcome.response);
	}

	throw bridgeErrorFor(outcome, codeToKind(outcome.exitCode), "verifier capability probe failed");
}
