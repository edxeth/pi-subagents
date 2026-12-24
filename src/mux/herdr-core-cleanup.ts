import { accessSync, constants as fsConstants } from "node:fs";
import { hostname } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { nodeScriptArgv } from "../launch/process/script-argv.ts";
import { traceSubagentLaunch } from "../launch/process/trace.ts";
import { isCliJsonObject, stringField } from "./cli-json.ts";
import {
	HOSTED_BACKGROUND_LABEL,
	HOSTED_OWNER_LABEL,
	isHerdrCoreTerminalMissing,
	removeHerdrCoreTerminalAsync,
	runHerdrCoreJsonAsync,
} from "./herdr-core.ts";

export interface HerdrCoreTerminalLabels {
	state: string | undefined;
	labels: Record<string, string>;
}

export interface HostedTerminalCore {
	listFinished: (label: string) => Promise<string[]>;
	get: (terminal: string) => Promise<HerdrCoreTerminalLabels>;
	remove: (terminal: string) => Promise<void>;
	startDetached: (argv: string[]) => Promise<string>;
}

export type ProcessSignalProbe = Pick<NodeJS.Process, "kill">;

const MAX_SWEEP_CANDIDATES = 50;

const REAPER_DEADLINE_MS = 60_000;

const REAPER_PATH = fileURLToPath(new URL("./herdr-core-reaper.mjs", import.meta.url));

const OWNER_VALUE = /^([1-9][0-9]*)@(.+)$/;

const HERDR_CORE_BIN = "herdr-core";

export async function getHerdrCoreLabelsAsync(terminal: string) {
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
	} satisfies HerdrCoreTerminalLabels;
}

export async function listFinishedHerdrCoreTerminalsAsync(label: string) {
	const reply = await runHerdrCoreJsonAsync(`ls --all --label ${label}`, ["ls", "--all", "--json", "--label", label]);
	const terminals = Array.isArray(reply.terminals) ? reply.terminals : [];

	return terminals.flatMap((terminal) => {
		if (!isCliJsonObject(terminal) || stringField(terminal, "state") !== "finished") return [];
		const address = stringField(terminal, "address");

		return address ? [address] : [];
	});
}

export async function startDetachedHerdrCoreProgramAsync(argv: string[]) {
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

export function resolveHerdrCoreBinary(path: string | undefined) {
	if (!path) return undefined;

	for (const folder of path.split(delimiter)) {
		if (!folder) continue;
		const candidate = join(folder, HERDR_CORE_BIN);

		try {
			accessSync(candidate, fsConstants.X_OK);

			return candidate;
		} catch {}
	}

	return undefined;
}

export function isHostedOwnerGone(
	owner: string | undefined,
	probe: ProcessSignalProbe = process,
	host: string = hostname(),
) {
	const match = owner === undefined ? null : OWNER_VALUE.exec(owner);

	if (!match || match[2] !== host) return false;

	try {
		probe.kill(Number(match[1]), 0);

		return false;
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "ESRCH";
	}
}

function isLocalHostedTerminal(address: string, labels: Readonly<Record<string, string>>) {
	return !address.includes("/") && labels[HOSTED_BACKGROUND_LABEL] === "1" && labels[HOSTED_OWNER_LABEL] !== undefined;
}

let nextCandidate: number | undefined;

function nextSweepBatch(candidates: string[]) {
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

export function sweepOrphanedHostedTerminals(
	core: HostedTerminalCore = herdrCore,
	isOwnerGone: (owner: string | undefined) => boolean = isHostedOwnerGone,
) {
	runningSweep ??= sweep(core, isOwnerGone).finally(() => {
		runningSweep = undefined;
	});

	return runningSweep;
}

async function sweep(core: HostedTerminalCore, isOwnerGone: (owner: string | undefined) => boolean) {
	let candidates: string[];

	try {
		candidates = await core.listFinished(`${HOSTED_BACKGROUND_LABEL}=1`);
	} catch (error) {
		traceSubagentLaunch("herdr-core.sweep-failed", { error: error instanceof Error ? error.message : String(error) });

		return;
	}

	for (const terminal of nextSweepBatch(candidates.filter((address) => !address.includes("/")))) {
		try {
			// oxlint-disable-next-line no-await-in-loop -- one terminal at a time, so a sweep never runs many herdr-core processes at once.
			const { state, labels } = await core.get(terminal);
			const owner = labels[HOSTED_OWNER_LABEL];

			if (state !== "finished" || !isLocalHostedTerminal(terminal, labels) || !isOwnerGone(owner)) continue;
			// oxlint-disable-next-line no-await-in-loop -- each terminal is read again after the listing and its own facts decide its removal.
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

export async function handOffHostedTerminal(
	terminal: string,
	core: HostedTerminalCore = herdrCore,
	isOwnerGone: (owner: string | undefined) => boolean = isHostedOwnerGone,
	findBinary: () => string | undefined = () => resolveHerdrCoreBinary(process.env.PATH),
) {
	if (terminal.includes("/")) return;
	const { labels } = await core.get(terminal);
	const owner = labels[HOSTED_OWNER_LABEL];

	if (!isLocalHostedTerminal(terminal, labels) || !isOwnerGone(owner)) return;
	const binary = findBinary();

	if (!binary) throw new Error(`no herdr-core binary on PATH to remove terminal ${terminal} of gone owner ${owner}`);
	await core.startDetached(nodeScriptArgv(REAPER_PATH, [binary, terminal, owner, String(REAPER_DEADLINE_MS)]));
}
