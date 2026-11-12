import { accessSync, constants as fsConstants } from "node:fs";
import { hostname } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { nodeScriptArgv } from "../launch/script-argv.ts";
import { traceSubagentLaunch } from "../launch/trace.ts";
import { isCliJsonObject, stringField } from "./cli-json.ts";
import {
	HOSTED_BACKGROUND_LABEL,
	HOSTED_OWNER_LABEL,
	isHerdrCoreTerminalMissing,
	removeHerdrCoreTerminalAsync,
	runHerdrCoreJsonAsync,
} from "./herdr-core.ts";

/**
 * Removal of hosted terminals whose owner is gone (README "Background children"; the owner label in herdr-core.ts).
 * A hosted child whose owner is gone when its session ends hands its own terminal to a reaper, which removes it once
 * it finishes. A sweep removes the rest: the terminals of owners that ended after their child. Both judge only the
 * owner label, never whether the parent's terminal still runs: Pi often runs in a shell terminal that outlives it.
 * Loaded on first use, outside the startup import graph.
 */

/** A terminal's lifecycle state (`live` or `finished`) and its labels. */
export interface HerdrCoreTerminalLabels {
	state: string | undefined;
	labels: Record<string, string>;
}

/** The herdr-core calls the cleanup makes. */
export interface HostedTerminalCore {
	listFinished: (label: string) => Promise<string[]>;
	get: (terminal: string) => Promise<HerdrCoreTerminalLabels>;
	remove: (terminal: string) => Promise<void>;
	startDetached: (argv: string[]) => Promise<string>;
}

export type ProcessSignalProbe = Pick<NodeJS.Process, "kill">;

/** One sweep judges at most this many terminals; the next sweep of this process goes on after the last one judged. */
const MAX_SWEEP_CANDIDATES = 50;

/** How long a reaper waits for the child's terminal to finish: the child's process ends right after its session. */
const REAPER_DEADLINE_MS = 60_000;

const REAPER_PATH = fileURLToPath(new URL("./herdr-core-reaper.mjs", import.meta.url));

const OWNER_VALUE = /^([1-9][0-9]*)@(.+)$/;

const HERDR_CORE_BIN = "herdr-core";

export async function getHerdrCoreLabelsAsync(terminal: string): Promise<HerdrCoreTerminalLabels> {
	const reply = await runHerdrCoreJsonAsync(`get ${terminal}`, ["get", terminal, "--json"]);
	const labels = isCliJsonObject(reply.labels) ? reply.labels : {};

	return {
		state: stringField(reply, "state"),
		labels: Object.fromEntries(
			Object.keys(labels).flatMap((key) => {
				const value = stringField(labels, key);

				return value === undefined ? [] : [[key, value]];
			}),
		),
	};
}

/** The addresses of the finished terminals that carry the label `key=value`. */
export async function listFinishedHerdrCoreTerminalsAsync(label: string): Promise<string[]> {
	const reply = await runHerdrCoreJsonAsync(`ls --all --label ${label}`, ["ls", "--all", "--json", "--label", label]);
	const terminals = Array.isArray(reply.terminals) ? reply.terminals : [];

	return terminals.flatMap((terminal) => {
		if (!isCliJsonObject(terminal) || stringField(terminal, "state") !== "finished") return [];
		const address = stringField(terminal, "address");

		return address ? [address] : [];
	});
}

/**
 * Start a program in a terminal with no parent, which herdr-core removes once the program exits (`--rm`: no parent
 * waits for its exit code), so it outlives the terminal it was started from and leaves nothing behind.
 */
export async function startDetachedHerdrCoreProgramAsync(argv: string[]): Promise<string> {
	const operation = "run --no-parent --rm";

	const reply = await runHerdrCoreJsonAsync(operation, [
		"run",
		"--bg",
		"--json",
		"--no-parent",
		"--rm",
		"--no-notify",
		"--",
		...argv,
	]);

	const address = stringField(reply, "address");

	if (!address) throw new Error(`herdr-core ${operation} failed: reply has no terminal address`);

	return address;
}

/**
 * The absolute path of the herdr-core binary in a PATH, for a program that runs in a terminal: a terminal gets the
 * herdr-core server's environment, whose PATH may not find it. Undefined when no PATH entry holds it.
 */
export function resolveHerdrCoreBinary(path: string | undefined): string | undefined {
	if (!path) return undefined;

	for (const folder of path.split(delimiter)) {
		if (!folder) continue;
		const candidate = join(folder, HERDR_CORE_BIN);

		try {
			accessSync(candidate, fsConstants.X_OK);

			return candidate;
		} catch {
			// Not in this folder, or not executable there: the next PATH entry may hold it.
		}
	}

	return undefined;
}

/**
 * Whether the owner an owner label names is gone for certain: a process of this host whose pid no process holds. A
 * process that holds the pid keeps the terminal, whether it is the owner, a zombie, or a later process that reuses the
 * pid, since only the owner can be reading the output, and a reused pid only delays the cleanup. A label of another
 * host, or one that is not `<pid>@<hostname>`, names a process this host cannot see, so it is never gone here.
 */
export function isHostedOwnerGone(
	owner: string | undefined,
	probe: ProcessSignalProbe = process,
	host: string = hostname(),
): boolean {
	const match = owner === undefined ? null : OWNER_VALUE.exec(owner);

	if (!match || match[2] !== host) return false;

	try {
		probe.kill(Number(match[1]), 0);

		return false;
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "ESRCH";
	}
}

/**
 * Whether a terminal is a hosted terminal of this machine that names its owner: a local address, the hosted marker,
 * and an owner label. Every removal decision starts from it; a terminal of another machine (`machine/t7`) belongs to
 * the Pi processes of that machine.
 */
function isLocalHostedTerminal(address: string, labels: Readonly<Record<string, string>>): boolean {
	return !address.includes("/") && labels[HOSTED_BACKGROUND_LABEL] === "1" && labels[HOSTED_OWNER_LABEL] !== undefined;
}

/**
 * Where the next sweep of this process starts in the candidate list: after the last terminal the previous sweep judged,
 * and at a random place in a new process, so terminals that stay never hide the ones listed after them from every sweep.
 */
let nextCandidate: number | undefined;

function nextSweepBatch(candidates: string[]): string[] {
	if (candidates.length <= MAX_SWEEP_CANDIDATES) return candidates;
	const start = (nextCandidate ?? Math.floor(Math.random() * candidates.length)) % candidates.length;
	nextCandidate = start + MAX_SWEEP_CANDIDATES;

	return [...candidates.slice(start), ...candidates.slice(0, start)].slice(0, MAX_SWEEP_CANDIDATES);
}

const herdrCore: HostedTerminalCore = {
	listFinished: listFinishedHerdrCoreTerminalsAsync,
	get: getHerdrCoreLabelsAsync,
	remove: removeHerdrCoreTerminalAsync,
	startDetached: startDetachedHerdrCoreProgramAsync,
};

let runningSweep: Promise<void> | undefined;

/**
 * Remove each finished hosted terminal of this machine whose owner is gone, a bounded batch per sweep. Never throws,
 * and a sweep that runs already is joined, not repeated.
 */
export function sweepOrphanedHostedTerminals(
	core: HostedTerminalCore = herdrCore,
	isOwnerGone: (owner: string | undefined) => boolean = isHostedOwnerGone,
): Promise<void> {
	runningSweep ??= sweep(core, isOwnerGone).finally(() => {
		runningSweep = undefined;
	});

	return runningSweep;
}

async function sweep(core: HostedTerminalCore, isOwnerGone: (owner: string | undefined) => boolean): Promise<void> {
	let candidates: string[];

	try {
		candidates = await core.listFinished(`${HOSTED_BACKGROUND_LABEL}=1`);
	} catch (error) {
		traceSubagentLaunch("herdr-core.sweep-failed", { error: error instanceof Error ? error.message : String(error) });

		return;
	}

	for (const terminal of nextSweepBatch(candidates.filter((address) => !address.includes("/")))) {
		try {
			// One terminal at a time, so a sweep never runs many herdr-core processes at once. Each terminal is read
			// again after the listing, and its own facts decide; `hc rm` itself refuses a terminal that runs again.
			// oxlint-disable-next-line no-await-in-loop
			const { state, labels } = await core.get(terminal);
			const owner = labels[HOSTED_OWNER_LABEL];

			if (state !== "finished" || !isLocalHostedTerminal(terminal, labels) || !isOwnerGone(owner)) continue;
			// oxlint-disable-next-line no-await-in-loop
			await core.remove(terminal);
			traceSubagentLaunch("herdr-core.sweep-removed", { terminal, owner });
		} catch (error) {
			if (error instanceof Error && isHerdrCoreTerminalMissing(error)) continue;
			traceSubagentLaunch("herdr-core.sweep-terminal-failed", {
				terminal,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
}

/**
 * At the end of a hosted child's session: when the owner of the child's terminal is gone, start a reaper that removes
 * the terminal once it finishes. With the owner alive, the owner removes it after it read the output.
 */
export async function handOffHostedTerminal(
	terminal: string,
	core: HostedTerminalCore = herdrCore,
	isOwnerGone: (owner: string | undefined) => boolean = isHostedOwnerGone,
	findBinary: () => string | undefined = () => resolveHerdrCoreBinary(process.env.PATH),
): Promise<void> {
	if (terminal.includes("/")) return;
	const { labels } = await core.get(terminal);
	const owner = labels[HOSTED_OWNER_LABEL];

	if (!isLocalHostedTerminal(terminal, labels) || !isOwnerGone(owner)) return;
	const binary = findBinary();

	if (!binary) throw new Error(`no herdr-core binary on PATH to remove terminal ${terminal} of gone owner ${owner}`);
	await core.startDetached(nodeScriptArgv(REAPER_PATH, [binary, terminal, owner, String(REAPER_DEADLINE_MS)]));
}
