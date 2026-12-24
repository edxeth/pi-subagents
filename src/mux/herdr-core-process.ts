import { isPidAlive } from "../process/pid-liveness.ts";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { constants } from "node:os";
import { traceSubagentLaunch } from "../launch/process/trace.ts";
import type { BackgroundChildProcess } from "../types.ts";
import {
	getHerdrCoreExitAsync,
	isHerdrCoreTerminalMissing,
	readHerdrCoreScreenAsync,
	removeHerdrCoreTerminalAsync,
} from "./herdr-core.ts";

const PROGRAM_CHECK_MS = 100;

const FACTS_CHECK_MS = 2000;

const OUTPUT_TAIL_LINES = 100;

const OUTPUT_TAIL_CHARS = 4000;

function isSignalName(name: string): name is NodeJS.Signals {
	return name in constants.signals;
}

function signalName(signal: number | null) {
	if (signal === null) return null;
	const name = Object.entries(constants.signals).find(([, value]) => value === signal)?.[0];

	return name !== undefined && isSignalName(name) ? name : null;
}

export interface StartMarkers {
	folder: string;
	spawnedFile: string;
	spawnFailedFile: string;
}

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
		this.programTimer = setInterval(() => {
			this.checkStart();

			if (!isPidAlive(pid)) void this.check();
		}, PROGRAM_CHECK_MS).unref();
		this.factsTimer = setInterval(() => void this.check(), FACTS_CHECK_MS).unref();
		this.acknowledgementTimer = setTimeout(() => this.reportSpawn(), acknowledgementMs).unref();
	}

	stopWatching() {
		this.finished = true;
		this.clearTimers();
		rmSync(this.markers.folder, { recursive: true, force: true });
	}

	private clearTimers() {
		clearInterval(this.programTimer);
		clearInterval(this.factsTimer);
		clearTimeout(this.acknowledgementTimer);
	}

	private reportSpawn() {
		if (this.spawnReported || this.failureReported) return;
		this.spawnReported = true;
		this.emit("spawn");
	}

	private checkStart() {
		if (this.failureReported) return;

		if (existsSync(this.markers.spawnedFile)) {
			this.reportSpawn();

			return;
		}

		if (!existsSync(this.markers.spawnFailedFile)) return;
		this.failureReported = true;
		const reason = readFileSync(this.markers.spawnFailedFile, "utf8").trim();
		const message = `the launcher could not start the child: ${reason}`;

		if (this.listenerCount("error") > 0) this.emit("error", new Error(message));
		else traceSubagentLaunch("herdr-core.process-start-failed", { terminal: this.terminal, error: message });
	}

	kill(signal: NodeJS.Signals = "SIGTERM") {
		try {
			process.kill(this.pid, signal);

			return true;
		} catch (error) {
			process.nextTick(() => this.emit("error", error));

			return false;
		}
	}

	ref() {}

	unref() {}

	private async check() {
		if (this.finished || this.checking) return;
		this.checking = true;

		try {
			const exit = await getHerdrCoreExitAsync(this.terminal);

			if (exit.pid !== undefined && exit.pid !== this.pid) await this.finish(null, null, false);
			else if (exit.state === "finished") await this.finish(exit.exitCode, signalName(exit.signal));
		} catch (error) {
			if (error instanceof Error && isHerdrCoreTerminalMissing(error)) {
				await this.finish(null, null, false);

				return;
			}

			traceSubagentLaunch("herdr-core.process-check-failed", {
				terminal: this.terminal,
				error: error instanceof Error ? error.message : String(error),
			});
		} finally {
			this.checking = false;
		}
	}

	private async finish(exitCode: number | null, signal: NodeJS.Signals | null, ownTerminal = true) {
		this.finished = true;
		this.clearTimers();
		this.checkStart();
		this.reportSpawn();
		rmSync(this.markers.folder, { recursive: true, force: true });

		if (ownTerminal) await this.collectTerminal();
		this.exitCode = exitCode;
		this.signalCode = signal;
		this.emit("exit", exitCode, signal);
	}

	private async collectTerminal() {
		try {
			this.onOutput((await readHerdrCoreScreenAsync(this.terminal, OUTPUT_TAIL_LINES)).slice(-OUTPUT_TAIL_CHARS));
		} catch (error) {
			traceSubagentLaunch("herdr-core.process-output-failed", {
				terminal: this.terminal,
				error: error instanceof Error ? error.message : String(error),
			});
		}

		try {
			await removeHerdrCoreTerminalAsync(this.terminal);
		} catch (error) {
			traceSubagentLaunch("herdr-core.process-remove-failed", {
				terminal: this.terminal,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
}
