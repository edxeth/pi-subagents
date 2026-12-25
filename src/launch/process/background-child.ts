import { spawn } from "node:child_process";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isMuxAvailable } from "../../mux/core.ts";
import { closeHerdrCoreTerminal, getHerdrCoreTerminal, startHerdrCoreChild } from "../../mux/herdr-core.ts";
import { sweepOrphanedHostedTerminals } from "../../mux/herdr-core-cleanup.ts";
import { HerdrCoreTerminalProcess, type StartMarkers } from "../../mux/herdr-core-process.ts";
import { hostedOwnerLabels } from "../../mux/hosted-terminal-owner.ts";
import { endChildInput } from "../../process/child-input.ts";
import type { ParentClosePolicy, RunningSubagent } from "../../types.ts";
import type { PiInvocation } from "./child-command.ts";
import { buildParentEnvSnapshot, HOSTED_TERMINAL_IDENTITY_KEYS } from "./child-env.ts";
import { createCapsuleFolder, type EnvCapsule, removeCapsuleFolder, writeEnvCapsule } from "./env-capsule.ts";
import { runChildArgv } from "./run-child-argv.ts";
import { SPAWN_ACKNOWLEDGEMENT_TIMEOUT_MS } from "./spawn-acknowledgement.ts";
import { traceSubagentLaunch } from "../../trace.ts";

const START_GATE_TIMEOUT_MS = 30_000;

const OUTPUT_TAIL_CHARS = 4000;

interface BackgroundChildStart {
	name: string;
	invocation: PiInvocation;
	cwd: string | undefined;
	envOverrides: Record<string, string>;
	denyPatterns: string[];
	parentClosePolicy: ParentClosePolicy;
	stdinText?: string;
}

interface HostedStartGate {
	rename(from: string, to: string): void;
	timeoutMs: number;
}

const SYSTEM_START_GATE: HostedStartGate = { rename: renameSync, timeoutMs: START_GATE_TIMEOUT_MS };

type HostedBackgroundOutcome =
	| { kind: "hosted"; terminal: string; child: HerdrCoreTerminalProcess }
	| { kind: "fallback"; reason: string };

function hostedCapsule(
	start: BackgroundChildStart,
	startGateFile: string,
	startGateTimeoutMs: number,
	markers: StartMarkers,
) {
	const capsule: EnvCapsule = {
		command: start.invocation.command,
		args: start.invocation.args,
		parentEnv: buildParentEnvSnapshot(process.env, start.denyPatterns),
		overrides: start.envOverrides,
		paneIdentityKeys: HOSTED_TERMINAL_IDENTITY_KEYS,
		// WARNING: keep false: the runtime signals the terminal program's whole group, so the child already gets every signal once.
		forwardSignals: false,
		startGateFile,
		startGateTimeoutMs,
		spawnedFile: markers.spawnedFile,
		spawnFailedFile: markers.spawnFailedFile,
	};

	if (start.cwd) capsule.cwd = start.cwd;

	if (start.stdinText === undefined) capsule.stdinIgnore = true;
	else capsule.stdinText = start.stdinText;

	return capsule;
}

function closeUntrackedTerminal(terminal: string) {
	try {
		closeHerdrCoreTerminal(terminal);
	} catch (error) {
		traceSubagentLaunch("background.host-close-failed", {
			terminal,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

interface PreparedStart {
	readyFile: string;
	gateFile: string;
	markers: StartMarkers;
	argv: string[];
}

function prepareStart(start: BackgroundChildStart, gateTimeoutMs: number) {
	const folder = createCapsuleFolder();

	try {
		// WARNING: a folder of its own: the launcher removes the gate's folder once the gate opened, before it writes its markers.
		const gateFolder = join(folder, "gate");
		mkdirSync(gateFolder);
		const readyFile = join(gateFolder, "ready");
		const gateFile = join(gateFolder, "open");

		const markers: StartMarkers = {
			folder,
			spawnedFile: join(folder, "spawned"),
			spawnFailedFile: join(folder, "spawn-failed"),
		};

		writeFileSync(readyFile, "");
		const capsulePath = writeEnvCapsule(hostedCapsule(start, gateFile, gateTimeoutMs, markers), folder);

		return { readyFile, gateFile, markers, argv: runChildArgv(capsulePath) } satisfies PreparedStart;
	} catch (error) {
		removeCapsuleFolder(folder);
		throw error;
	}
}

function fallBack(name: string, reason: string, folder: string, terminal: string | undefined) {
	removeCapsuleFolder(folder);

	if (terminal) closeUntrackedTerminal(terminal);
	traceSubagentLaunch("background.host-fallback", { name, reason });

	return { kind: "fallback", reason } satisfies HostedBackgroundOutcome;
}

function openStartGate(readyFile: string, gateFile: string, gate: HostedStartGate) {
	try {
		gate.rename(readyFile, gateFile);

		return undefined;
	} catch (error) {
		if (!existsSync(readyFile)) return undefined;

		return error instanceof Error ? error : new Error(String(error));
	}
}

function startHostedChild(
	start: BackgroundChildStart,
	onOutput: (tail: string) => void,
	gateOverrides: Partial<HostedStartGate>,
) {
	if (!isMuxAvailable()) return undefined;

	const gate = { ...SYSTEM_START_GATE, ...gateOverrides };

	const { readyFile, gateFile, markers, argv } = prepareStart(start, gate.timeoutMs);
	let terminal: string | undefined;
	let child: HerdrCoreTerminalProcess;

	try {
		terminal = startHerdrCoreChild({
			name: start.name,
			parentClosePolicy: start.parentClosePolicy,
			appTab: undefined,
			argv,
			cwd: start.cwd,
			labels: hostedOwnerLabels(),
		});

		const { pid } = getHerdrCoreTerminal(terminal);

		if (pid === undefined) throw new Error(`herdr-core terminal ${terminal} reports no program pid`);
		child = new HerdrCoreTerminalProcess(terminal, pid, argv, markers, SPAWN_ACKNOWLEDGEMENT_TIMEOUT_MS, onOutput);
	} catch (error) {
		return fallBack(start.name, error instanceof Error ? error.message : String(error), markers.folder, terminal);
	}

	const shut = openStartGate(readyFile, gateFile, gate);

	if (shut === undefined) {
		void sweepOrphanedHostedTerminals();

		return { kind: "hosted", terminal, child } satisfies HostedBackgroundOutcome;
	}

	child.stopWatching();

	return fallBack(start.name, shut.message, markers.folder, terminal);
}

function appendTail(current: string | undefined, chunk: Buffer) {
	return `${current ?? ""}${chunk.toString()}`.slice(-OUTPUT_TAIL_CHARS);
}

function spawnChild(start: BackgroundChildStart) {
	const { invocation, parentClosePolicy } = start;
	const input = start.stdinText === undefined ? "ignore" : "pipe";
	const output = parentClosePolicy === "continue" ? "ignore" : "pipe";

	return spawn(invocation.command, invocation.args, {
		cwd: start.cwd,
		detached: true,
		stdio: [input, output, output],
		env: { ...buildParentEnvSnapshot(process.env, start.denyPatterns), ...start.envOverrides },
	});
}

export function startBackgroundChild(
	running: RunningSubagent,
	start: BackgroundChildStart,
	gateOverrides: Partial<HostedStartGate> = {},
) {
	const keepTerminalTail = (tail: string) => {
		running.stdoutTail = tail;
		running.stderrTail = tail;
	};

	const outcome = startHostedChild(start, keepTerminalTail, gateOverrides);

	running.hostedTerminal = outcome?.kind === "hosted" ? outcome.terminal : undefined;
	running.backgroundHostFallback = outcome?.kind === "fallback" ? outcome.reason : undefined;

	const child = outcome?.kind === "hosted" ? outcome.child : spawnChild(start);
	running.childProcess = child;
	endChildInput(child.stdin, start.stdinText);
	child.unref();
	child.stdout?.on("data", (chunk: Buffer) => {
		running.stdoutTail = appendTail(running.stdoutTail, chunk);
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		running.stderrTail = appendTail(running.stderrTail, chunk);
	});

	return child;
}
