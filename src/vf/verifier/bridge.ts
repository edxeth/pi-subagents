import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { endChildInput } from "../../launch/process/child-input.ts";
import { parseJson, readJsonObject, readJsonString, type JsonValue } from "../../session/session-json.ts";
import {
	buildProbePayload,
	buildSelectPayload,
	kindOfExitCode,
	readVerifierBridgeErrorKind,
	validateProbeResponse,
	validateSelectResponse,
	VERIFIER_INTERFACE_VARS,
	VerifierBridgeError,
	type VerifierRunnerPayload,
	type VerifierSelectRequest,
	type VerifierSettings,
} from "./bridge-contract.ts";
import { ensureVerifierRuntime, RUNNER_SCRIPT_PATH, VerifierRuntimeError } from "./venv.ts";

export function verifierBridgeBaseEnv(base: NodeJS.ProcessEnv) {
	const env = { ...base };

	for (const name of VERIFIER_INTERFACE_VARS) delete env[name];

	return env;
}

export function defaultVerifierCachePath(runDir: string) {
	return join(runDir, "cache.json");
}

export interface RunBridgeOptions {
	cwd?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
}

const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;

const KILL_GRACE_MS = 5000;

const STDOUT_CAP = 4 * 1024 * 1024;

const STDERR_TAIL = 64 * 1024;

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals) {
	if (child.pid == null) return;

	try {
		process.kill(-child.pid, signal);
	} catch {
		child.kill(signal);
	}
}

function resolveRunnerPython() {
	try {
		return ensureVerifierRuntime();
	} catch (error) {
		if (error instanceof VerifierRuntimeError) {
			throw new VerifierBridgeError("runtime", error.message, { detail: { repairSteps: error.repairSteps } });
		}

		throw error;
	}
}

function launchRunner(python: string, cwd: string | undefined) {
	try {
		return spawn(python, [RUNNER_SCRIPT_PATH], {
			stdio: ["pipe", "pipe", "pipe"],
			env: verifierBridgeBaseEnv(process.env),
			cwd,
			detached: true,
		});
	} catch (error) {
		throw new VerifierBridgeError(
			"spawn",
			`failed to start the verifier bridge (${python}): ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

interface ParsedRunnerStdout {
	response: JsonValue;
	parseError?: string;
}

function parseRunnerStdout(stdout: string, capped: boolean) {
	if (capped) return { response: null, parseError: "stdout exceeded the protocol cap" } satisfies ParsedRunnerStdout;

	const lines = stdout.split(/\r?\n/).filter((line) => line.trim().length > 0);

	if (lines.length !== 1) {
		return {
			response: null,
			parseError: `expected exactly one NDJSON response line, got ${lines.length}`,
		} satisfies ParsedRunnerStdout;
	}

	try {
		return { response: parseJson(lines[0]) } satisfies ParsedRunnerStdout;
	} catch (error) {
		return {
			response: null,
			parseError: `stdout was not one JSON line: ${error instanceof Error ? error.message : String(error)}`,
		} satisfies ParsedRunnerStdout;
	}
}

interface RunnerProgress {
	stdout: string;
	stdoutCapped: boolean;
	stderr: string;
	startError: string | null;
	stopReason: "timeout" | "cancelled" | null;
	killTimer: NodeJS.Timeout | undefined;
}

async function runRunnerProcess(payload: VerifierRunnerPayload, options: RunBridgeOptions) {
	const python = resolveRunnerPython();
	const child = launchRunner(python, options.cwd);
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

	const progress: RunnerProgress = {
		stdout: "",
		stdoutCapped: false,
		stderr: "",
		startError: null,
		stopReason: null,
		killTimer: undefined,
	};

	const stop = (reason: "timeout" | "cancelled") => {
		if (progress.stopReason) return;
		progress.stopReason = reason;
		killProcessGroup(child, "SIGTERM");
		progress.killTimer = setTimeout(() => killProcessGroup(child, "SIGKILL"), KILL_GRACE_MS);
	};

	const cancel = () => stop("cancelled");
	const deadline = setTimeout(() => stop("timeout"), timeoutMs);
	options.signal?.addEventListener("abort", cancel, { once: true });

	child.stdout.on("data", (chunk: Buffer) => {
		if (progress.stdout.length < STDOUT_CAP) progress.stdout += chunk.toString("utf8");
		else progress.stdoutCapped = true;
	});
	child.stderr.on("data", (chunk: Buffer) => {
		progress.stderr = (progress.stderr + chunk.toString("utf8")).slice(-STDERR_TAIL * 2);
	});
	child.on("error", (error) => {
		progress.startError = error.message;
	});

	const closed = new Promise<{ exitCode: number | null; signalName: string | null }>((resolve) => {
		child.on("close", (exitCode, signalName) => resolve({ exitCode, signalName }));
	});

	endChildInput(child.stdin, `${JSON.stringify(payload)}\n`);

	const { exitCode, signalName } = await closed;

	clearTimeout(deadline);
	clearTimeout(progress.killTimer);
	options.signal?.removeEventListener("abort", cancel);

	const stderrTail = progress.stderr.slice(-STDERR_TAIL);

	if (progress.stopReason === "timeout") {
		throw new VerifierBridgeError("timeout", `verifier bridge exceeded its ${timeoutMs}ms deadline and was killed`, {
			stderrTail,
		});
	}

	if (progress.stopReason === "cancelled") {
		throw new VerifierBridgeError("cancelled", "verifier bridge was cancelled; the process group was killed", {
			stderrTail,
		});
	}

	if (progress.startError !== null) {
		throw new VerifierBridgeError(
			"spawn",
			`verifier bridge process failed to start (${python}): ${progress.startError}`,
		);
	}

	return { ...parseRunnerStdout(progress.stdout, progress.stdoutCapped), exitCode, signalName, stderrTail };
}

type RunnerOutcome = Awaited<ReturnType<typeof runRunnerProcess>>;

function bridgeErrorFor(outcome: RunnerOutcome, context: string) {
	const { exitCode, signalName, parseError, stderrTail } = outcome;
	const response = readJsonObject(outcome.response);
	const error = readJsonObject(response.error);
	const kind = readVerifierBridgeErrorKind(readJsonString(error.kind) ?? "");

	if (response.ok === false && kind !== undefined) {
		return new VerifierBridgeError(kind, readJsonString(error.message) ?? "(no message)", { exitCode, stderrTail });
	}

	const suffix = stderrTail ? `\nstderr tail:\n${stderrTail}` : "";
	const signal = signalName ? ` (signal ${signalName})` : "";

	return new VerifierBridgeError(
		kindOfExitCode(exitCode),
		`${context}: bridge exited with code ${String(exitCode)}${signal}${suffix}`,
		{ exitCode, detail: parseError === undefined ? undefined : { protocol: parseError }, stderrTail },
	);
}

async function askRunner(payload: VerifierRunnerPayload, options: RunBridgeOptions, failureContext: string) {
	const outcome = await runRunnerProcess(payload, options);

	if (readJsonObject(outcome.response).ok === true && outcome.exitCode === 0) return outcome.response;

	throw bridgeErrorFor(outcome, failureContext);
}

export async function runVerifierSelect(request: VerifierSelectRequest, options: RunBridgeOptions = {}) {
	const response = await askRunner(buildSelectPayload(request), options, "verifier select failed");

	return validateSelectResponse(response, request.candidates.length);
}

export async function runVerifierProbe(verifier: VerifierSettings, options: RunBridgeOptions = {}) {
	const response = await askRunner(buildProbePayload(verifier), options, "verifier capability probe failed");

	return validateProbeResponse(response);
}
