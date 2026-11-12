import { EventEmitter } from "node:events";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { constants } from "node:os";
import { traceSubagentLaunch } from "../launch/trace.ts";
import type { BackgroundChildProcess } from "../types.ts";
import {
	getHerdrCoreExitAsync,
	isHerdrCoreTerminalMissing,
	readHerdrCoreScreenAsync,
	removeHerdrCoreTerminalAsync,
} from "./herdr-core.ts";

/** How often the handle checks that the program still runs. `kill(pid, 0)` starts no process, so this is cheap. */
const PROGRAM_CHECK_MS = 100;

/** How often hc itself is asked, whatever the pid check says: a pid can stay visible to the check after its program ended. */
const FACTS_CHECK_MS = 2000;

/** Terminal lines kept for the result's output tail, as a spawned child keeps its last 4000 characters of output. */
const OUTPUT_TAIL_LINES = 100;

const OUTPUT_TAIL_CHARS = 4000;

function isSignalName(name: string): name is NodeJS.Signals {
	return name in constants.signals;
}

function signalName(signal: number | null): NodeJS.Signals | null {
	if (signal === null) return null;
	const name = Object.entries(constants.signals).find(([, value]) => value === signal)?.[0];

	return name !== undefined && isSignalName(name) ? name : null;
}

function isProgramRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);

		return true;
	} catch (error) {
		// EPERM: a process holds the pid, though not one this user may signal; hc's own facts decide.
		return error instanceof Error && "code" in error && error.code === "EPERM";
	}
}

/** Where the child launcher reports the child's start (`spawnedFile`) or why it could not start it (`spawnFailedFile`). */
export interface StartMarkers {
	/** A private folder that holds both markers; removed once the program ended. */
	folder: string;
	spawnedFile: string;
	spawnFailedFile: string;
}

/**
 * The program of a herdr-core terminal that hosts a background child, seen as the child process the runtime watches.
 * The program is the child launcher and leads the terminal's process group, so the runtime signals and probes that
 * group as it does for a spawned child. The launcher's start markers are best effort, so only an affirmative report
 * counts: `error` when the launcher reports that the child could not start; `spawn` when it reports the start, or,
 * without a report, once the acknowledgement time has passed or the program ended: the child may have started, which
 * every caller treats as started. Its exit comes from hc: the exit code, or the signal that ended it. Once the program
 * ended, the handle keeps the terminal's last output for the result and removes the finished terminal.
 */
export class HerdrCoreTerminalProcess extends EventEmitter implements BackgroundChildProcess {
	readonly stdin = null;

	readonly stdout = null;

	readonly stderr = null;

	exitCode: number | null = null;

	signalCode: NodeJS.Signals | null = null;

	private finished = false;

	private checking = false;

	readonly terminal: string;

	readonly pid: number;

	readonly spawnargs: string[];

	private readonly onOutput: (tail: string) => void;

	private readonly markers: StartMarkers;

	private spawnReported = false;

	private failureReported = false;

	private readonly acknowledgementTimer: ReturnType<typeof setTimeout>;

	private readonly programTimer: ReturnType<typeof setInterval>;

	private readonly factsTimer: ReturnType<typeof setInterval>;

	/** `acknowledgementMs`: how long the launcher's start report may take before the start counts as unconfirmed. */
	constructor(
		terminal: string,
		pid: number,
		spawnargs: string[],
		markers: StartMarkers,
		acknowledgementMs: number,
		onOutput: (tail: string) => void,
	) {
		super();
		this.terminal = terminal;
		this.pid = pid;
		this.spawnargs = spawnargs;
		this.markers = markers;
		this.onOutput = onOutput;
		// Unreferenced: the watch that needs the exit keeps the parent alive; these timers never should.
		this.programTimer = setInterval(() => {
			this.checkStart();

			if (!isProgramRunning(pid)) void this.check();
		}, PROGRAM_CHECK_MS).unref();
		this.factsTimer = setInterval(() => void this.check(), FACTS_CHECK_MS).unref();
		this.acknowledgementTimer = setTimeout(() => this.reportSpawn(), acknowledgementMs).unref();
	}

	/** Stop watching a terminal whose child was never allowed to start (its start gate stayed shut). */
	stopWatching(): void {
		this.finished = true;
		this.clearTimers();
		rmSync(this.markers.folder, { recursive: true, force: true });
	}

	private clearTimers(): void {
		clearInterval(this.programTimer);
		clearInterval(this.factsTimer);
		clearTimeout(this.acknowledgementTimer);
	}

	private reportSpawn(): void {
		if (this.spawnReported || this.failureReported) return;
		this.spawnReported = true;
		this.emit("spawn");
	}

	/** Report what the launcher reported: the child's start, or that it could not start the child. */
	private checkStart(): void {
		if (this.failureReported) return;

		if (existsSync(this.markers.spawnedFile)) {
			this.reportSpawn();

			return;
		}

		if (!existsSync(this.markers.spawnFailedFile)) return;
		this.failureReported = true;
		const reason = readFileSync(this.markers.spawnFailedFile, "utf8").trim();
		const message = `the launcher could not start the child: ${reason}`;

		// An `error` nobody listens to would throw; the watcher and the start confirmations listen while it matters.
		if (this.listenerCount("error") > 0) this.emit("error", new Error(message));
		else traceSubagentLaunch("herdr-core.process-start-failed", { terminal: this.terminal, error: message });
	}

	/** Signal the program alone, as ChildProcess.kill does; the runtime signals the whole group itself. */
	kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
		try {
			process.kill(this.pid, signal);

			return true;
		} catch (error) {
			process.nextTick(() => this.emit("error", error));

			return false;
		}
	}

	ref(): void {}

	unref(): void {}

	private async check(): Promise<void> {
		if (this.finished || this.checking) return;
		this.checking = true;

		try {
			const exit = await getHerdrCoreExitAsync(this.terminal);

			// Another program under this address means this terminal is gone, like a removed one; its exit code is unknown.
			if (exit.pid !== undefined && exit.pid !== this.pid) await this.finish(null, null, false);
			else if (exit.state === "finished") await this.finish(exit.exitCode, signalName(exit.signal));
		} catch (error) {
			// Only a finished terminal can be removed, so a missing one has ended; its exit code is gone with it.
			if (error instanceof Error && isHerdrCoreTerminalMissing(error)) {
				await this.finish(null, null, false);

				return;
			}

			// A core that restarts or answers late: the next check asks again. The runtime's own process-group probe
			// still ends the watch once the program is gone.
			traceSubagentLaunch("herdr-core.process-check-failed", {
				terminal: this.terminal,
				error: error instanceof Error ? error.message : String(error),
			});
		} finally {
			this.checking = false;
		}
	}

	/** `ownTerminal`: whether the address still names this terminal, whose output and removal are this handle's. */
	private async finish(exitCode: number | null, signal: NodeJS.Signals | null, ownTerminal = true): Promise<void> {
		this.finished = true;
		this.clearTimers();
		this.checkStart();
		// Without a report, the program's end does not prove the child never ran: it may have started.
		this.reportSpawn();
		rmSync(this.markers.folder, { recursive: true, force: true });

		if (ownTerminal) await this.collectTerminal();
		this.exitCode = exitCode;
		this.signalCode = signal;
		this.emit("exit", exitCode, signal);
	}

	/** Keep the finished terminal's last output for the result, then remove the terminal. */
	private async collectTerminal(): Promise<void> {
		try {
			this.onOutput((await readHerdrCoreScreenAsync(this.terminal, OUTPUT_TAIL_LINES)).slice(-OUTPUT_TAIL_CHARS));
		} catch (error) {
			// The exit stands without its output tail.
			traceSubagentLaunch("herdr-core.process-output-failed", {
				terminal: this.terminal,
				error: error instanceof Error ? error.message : String(error),
			});
		}

		try {
			await removeHerdrCoreTerminalAsync(this.terminal);
		} catch (error) {
			// A terminal left behind is listed by `hc ls --all`; the exit stands.
			traceSubagentLaunch("herdr-core.process-remove-failed", {
				terminal: this.terminal,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
}
