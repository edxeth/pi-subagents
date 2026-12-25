import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isMuxAvailable } from "../../mux/core.ts";
import { closeHerdrCoreTerminal, getHerdrCoreTerminal, startHerdrCoreChild } from "../../mux/herdr-core.ts";
import { sweepOrphanedHostedTerminals } from "../../mux/herdr-core-cleanup.ts";
import { HerdrCoreTerminalProcess, type StartMarkers } from "../../mux/herdr-core-process.ts";
import { hostedOwnerLabels } from "../../mux/hosted-terminal-owner.ts";
import type { ParentClosePolicy } from "../../types.ts";
import type { PiInvocation } from "./child-command.ts";
import { buildParentEnvSnapshot } from "./child-env.ts";
import { disposeEnvCapsule, type EnvCapsule, writeEnvCapsule } from "./env-capsule.ts";
import { nodeScriptArgv } from "./script-argv.ts";
import { getRunChildLauncherPath } from "./shell-command.ts";
import { SPAWN_ACKNOWLEDGEMENT_TIMEOUT_MS } from "./spawn-acknowledgement.ts";
import { traceSubagentLaunch } from "./trace.ts";

const TERMINAL_IDENTITY_KEYS = [
	"HC_TERMINAL_ID",
	"HC_SCOPE",
	"HC_SESSION",
	"HC_TERMINAL_SOCKET",
	"TERM",
	"TERM_PROGRAM",
	"COLORTERM",
];

const START_GATE_TIMEOUT_MS = 30_000;

export interface HostedBackgroundStart {
	name: string;
	invocation: PiInvocation;
	cwd: string | undefined;
	envOverrides: Record<string, string>;
	denyPatterns: string[];
	parentClosePolicy: ParentClosePolicy;
	stdinText?: string;
	onOutput: (tail: string) => void;
}

export interface HostedStartGate {
	rename(from: string, to: string): void;
	timeoutMs: number;
}

const SYSTEM_START_GATE: HostedStartGate = { rename: renameSync, timeoutMs: START_GATE_TIMEOUT_MS };

type HostedBackgroundOutcome =
	| { kind: "hosted"; terminal: string; child: HerdrCoreTerminalProcess }
	| { kind: "fallback"; reason: string };

function hostedCapsule(
	start: HostedBackgroundStart,
	startGateFile: string,
	startGateTimeoutMs: number,
	markers: StartMarkers,
) {
	const capsule: EnvCapsule = {
		command: start.invocation.command,
		args: start.invocation.args,
		parentEnv: buildParentEnvSnapshot(process.env, start.denyPatterns),
		overrides: start.envOverrides,
		paneIdentityKeys: [...TERMINAL_IDENTITY_KEYS],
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

interface HostedStartParts {
	gateFolder: string;
	markerFolder: string;
	capsulePath: string;
	terminal: string | undefined;
}

function fallBack(name: string, reason: string, parts: HostedStartParts) {
	rmSync(parts.gateFolder, { recursive: true, force: true });
	rmSync(parts.markerFolder, { recursive: true, force: true });

	if (parts.terminal) closeUntrackedTerminal(parts.terminal);
	disposeEnvCapsule(parts.capsulePath);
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

export function startHostedBackgroundChild(start: HostedBackgroundStart, gateOverrides: Partial<HostedStartGate> = {}) {
	if (!isMuxAvailable()) return undefined;

	const gate = { ...SYSTEM_START_GATE, ...gateOverrides };

	const gateFolder = mkdtempSync(join(tmpdir(), "pi-subagent-gate-"));
	const readyFile = join(gateFolder, "ready");
	const gateFile = join(gateFolder, "open");
	const markerFolder = mkdtempSync(join(tmpdir(), "pi-subagent-start-"));

	const markers: StartMarkers = {
		folder: markerFolder,
		spawnedFile: join(markerFolder, "spawned"),
		spawnFailedFile: join(markerFolder, "spawn-failed"),
	};

	writeFileSync(readyFile, "");
	const capsulePath = writeEnvCapsule(hostedCapsule(start, gateFile, gate.timeoutMs, markers));
	const argv = nodeScriptArgv(getRunChildLauncherPath(), [capsulePath]);
	const parts: HostedStartParts = { gateFolder, markerFolder, capsulePath, terminal: undefined };
	let child: HerdrCoreTerminalProcess;

	try {
		const terminal = startHerdrCoreChild({
			name: start.name,
			parentClosePolicy: start.parentClosePolicy,
			appTab: undefined,
			argv,
			cwd: start.cwd,
			labels: hostedOwnerLabels(),
		});

		parts.terminal = terminal;
		const { pid } = getHerdrCoreTerminal(terminal);

		if (pid === undefined) throw new Error(`herdr-core terminal ${terminal} reports no program pid`);
		child = new HerdrCoreTerminalProcess(
			terminal,
			pid,
			argv,
			markers,
			SPAWN_ACKNOWLEDGEMENT_TIMEOUT_MS,
			start.onOutput,
		);
	} catch (error) {
		return fallBack(start.name, error instanceof Error ? error.message : String(error), parts);
	}

	const shut = openStartGate(readyFile, gateFile, gate);

	if (shut === undefined) {
		void sweepOrphanedHostedTerminals();

		return { kind: "hosted", terminal: child.terminal, child } satisfies HostedBackgroundOutcome;
	}

	child.stopWatching();

	return fallBack(start.name, shut.message, parts);
}
