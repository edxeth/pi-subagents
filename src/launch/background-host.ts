import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostsBackgroundChildren } from "../mux/core.ts";
import {
	closeHerdrCoreTerminal,
	getHerdrCoreTerminal,
	hostedOwnerLabels,
	startHerdrCoreChild,
} from "../mux/herdr-core.ts";
import { HerdrCoreTerminalProcess, type StartMarkers } from "../mux/herdr-core-process.ts";
import { sweepHostedTerminalsInBackground } from "../runtime/hosted-terminal-sweep.ts";
import type { ParentClosePolicy } from "../types.ts";
import type { PiInvocation } from "./child-command.ts";
import { buildParentEnvSnapshot } from "./child-env.ts";
import { disposeEnvCapsule, type EnvCapsule, writeEnvCapsule } from "./env-capsule.ts";
import { nodeScriptArgv } from "./script-argv.ts";
import { getRunChildLauncherPath } from "./shell-command.ts";
import { SPAWN_ACKNOWLEDGEMENT_TIMEOUT_MS } from "./spawn-acknowledgement.ts";
import { traceSubagentLaunch } from "./trace.ts";

/**
 * Background children of a herdr-core parent run in a herdr-core terminal of their own: a child of the parent's
 * terminal without app labels, so the Herdr app and the phone app list it under its parent without opening a pane
 * (README "herdr-core children"). It is still the `pi -p` run a spawned background child is, with the same argv,
 * environment and input; the runtime watches, signals and probes the terminal program's process group as it does a
 * spawned child's.
 */

/**
 * The only values the child takes from its terminal: the terminal's own identity. Everything else comes from the
 * parent's deny-filtered snapshot, as for a spawned child, because the terminal's environment is the core server's,
 * which no `deny-env` filtered.
 */
const TERMINAL_IDENTITY_KEYS = [
	"HC_TERMINAL_ID",
	"HC_SCOPE",
	"HC_SESSION",
	"HC_TERMINAL_SOCKET",
	"TERM",
	"TERM_PROGRAM",
	"COLORTERM",
];

/**
 * How long the launcher waits for the parent to open the start gate. The parent opens it right after `hc run` and
 * `hc get` answer, each bounded by the CLI timeout, so this allows both with room to spare.
 */
const START_GATE_TIMEOUT_MS = 30_000;

export interface HostedBackgroundStart {
	/** Readable part of the terminal's hc name. */
	name: string;
	invocation: PiInvocation;
	cwd: string | undefined;
	/** The launch's controlled overrides (frontmatter `env:` plus PI_* control variables). */
	envOverrides: Record<string, string>;
	denyPatterns: string[];
	parentClosePolicy: ParentClosePolicy;
	/** Piped to the child and closed (a resumed run's prompt); without it the child gets no input, as when spawned. */
	stdinText?: string;
	/** Receives the terminal's last output (stdout and stderr merged) once the child ended, for the result's tails. */
	onOutput: (tail: string) => void;
}

export type HostedBackgroundOutcome =
	| { kind: "hosted"; terminal: string; child: HerdrCoreTerminalProcess }
	| { kind: "fallback"; reason: string };

function hostedCapsule(start: HostedBackgroundStart, startGateFile: string, markers: StartMarkers): EnvCapsule {
	const capsule: EnvCapsule = {
		command: start.invocation.command,
		args: start.invocation.args,
		parentEnv: buildParentEnvSnapshot(process.env, start.denyPatterns),
		overrides: start.envOverrides,
		paneIdentityKeys: [...TERMINAL_IDENTITY_KEYS],
		// The runtime signals the terminal program's whole group, so the child already gets every signal once.
		forwardSignals: false,
		startGateFile,
		startGateTimeoutMs: START_GATE_TIMEOUT_MS,
		spawnedFile: markers.spawnedFile,
		spawnFailedFile: markers.spawnFailedFile,
	};

	if (start.cwd) capsule.cwd = start.cwd;

	if (start.stdinText === undefined) capsule.stdinIgnore = true;
	else capsule.stdinText = start.stdinText;

	return capsule;
}

/** Close a terminal whose launcher never got the start gate; it exits on its own at the gate deadline otherwise. */
function closeUntrackedTerminal(terminal: string): void {
	try {
		closeHerdrCoreTerminal(terminal);
	} catch (error) {
		traceSubagentLaunch("background.host-close-failed", {
			terminal,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

/** What a hosted start made before its gate opened, for the fallback to take back. */
interface HostedStartParts {
	gateFolder: string;
	markerFolder: string;
	capsulePath: string;
	terminal: string | undefined;
}

/** Give up a hosted start whose gate stayed shut: the child has not run in its terminal and never will. */
function fallBack(name: string, reason: string, parts: HostedStartParts): HostedBackgroundOutcome {
	// Without its ready file the gate can never open.
	rmSync(parts.gateFolder, { recursive: true, force: true });
	rmSync(parts.markerFolder, { recursive: true, force: true });

	if (parts.terminal) closeUntrackedTerminal(parts.terminal);
	disposeEnvCapsule(parts.capsulePath);
	traceSubagentLaunch("background.host-fallback", { name, reason });

	return { kind: "fallback", reason };
}

/**
 * Open the start gate by renaming its prepared ready file into place: the one step after which the child may start.
 * A ready file that is gone means the rename happened, whatever the call reported, so only an error that left the
 * ready file in place is a shut gate.
 */
function openStartGate(readyFile: string, gateFile: string): Error | undefined {
	try {
		renameSync(readyFile, gateFile);

		return undefined;
	} catch (error) {
		if (!existsSync(readyFile)) return undefined;

		return error instanceof Error ? error : new Error(String(error));
	}
}

/**
 * Start a background child in a herdr-core terminal when herdr-core is the backend; undefined otherwise. Everything
 * that can fail happens while the start gate is shut: the launcher starts the child only once the gate opens, so a
 * failure before then leaves a child that has not run and never will, and the caller may spawn it as a plain process
 * instead. Opening the gate is the irreversible last step; from then on the start counts, so nothing starts the child
 * a second time. A background child never depends on a multiplexer to run.
 */
export function startHostedBackgroundChild(start: HostedBackgroundStart): HostedBackgroundOutcome | undefined {
	if (!hostsBackgroundChildren()) return undefined;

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
	const capsulePath = writeEnvCapsule(hostedCapsule(start, gateFile, markers));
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

	const shut = openStartGate(readyFile, gateFile);

	if (shut === undefined) {
		// Each hosted start also removes the terminals that owners who are gone left behind.
		sweepHostedTerminalsInBackground();

		return { kind: "hosted", terminal: child.terminal, child };
	}

	child.stopWatching();

	return fallBack(start.name, shut.message, parts);
}
