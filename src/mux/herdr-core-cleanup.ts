import { fileURLToPath } from "node:url";
import { isSubagentChildEnvironment } from "../launch-contract/child-launch-env.ts";
import { nodeScriptArgv } from "../process/script-argv.ts";
import { traceSubagentLaunch } from "../trace.ts";
import { callerTerminal } from "./core.ts";
import { isJsonObject } from "../session/session-json.ts";
import { runCliJsonAsync, stringField } from "./herdr-cli.ts";
import { isHerdrCoreTerminalMissing, removeHerdrCoreTerminalAsync } from "./herdr-core.ts";
import {
	HOSTED_TERMINAL_FILTER,
	hostedOwnerLabels,
	hostedTerminalOwner,
	isHostedOwnerGone,
	isLocalTerminal,
} from "./hosted-terminal-owner.ts";
import { findOnPath } from "./runtime-probe.ts";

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

const MAX_SWEEP_CANDIDATES = 50;

const REAPER_DEADLINE_MS = 60_000;

const REAPER_PATH = fileURLToPath(new URL("./herdr-core-reaper.mjs", import.meta.url));

export async function getHerdrCoreLabelsAsync(terminal: string) {
	const reply = await runCliJsonAsync("herdr-core", `get ${terminal}`, ["get", terminal, "--json"]);
	const labels = isJsonObject(reply.labels) ? reply.labels : {};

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
	const reply = await runCliJsonAsync("herdr-core", `ls --all --label ${label}`, [
		"ls",
		"--all",
		"--json",
		"--label",
		label,
	]);

	const terminals = Array.isArray(reply.terminals) ? reply.terminals : [];

	return terminals.flatMap((terminal) => {
		if (!isJsonObject(terminal) || stringField(terminal, "state") !== "finished") return [];
		const address = stringField(terminal, "address");

		return address ? [address] : [];
	});
}

export async function startDetachedHerdrCoreProgramAsync(argv: string[]) {
	const operation = "run --no-parent --rm";

	const reply = await runCliJsonAsync("herdr-core", operation, [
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

export function sweepOrphanedHostedTerminals(core: HostedTerminalCore = herdrCore) {
	runningSweep ??= sweep(core).finally(() => {
		runningSweep = undefined;
	});

	return runningSweep;
}

export function scheduleHostedTerminalSweep(
	env: Readonly<Record<string, string | undefined>> = process.env,
	runSweep: () => Promise<void> = sweepOrphanedHostedTerminals,
) {
	if (isSubagentChildEnvironment(env) || !callerTerminal(env)) return;

	setTimeout(() => void runSweep(), 0);
}

async function sweep(core: HostedTerminalCore) {
	let candidates: string[];

	try {
		candidates = await core.listFinished(HOSTED_TERMINAL_FILTER);
	} catch (error) {
		traceSubagentLaunch("herdr-core.sweep-failed", { error: error instanceof Error ? error.message : String(error) });

		return;
	}

	for (const terminal of nextSweepBatch(candidates.filter(isLocalTerminal))) {
		try {
			// oxlint-disable-next-line no-await-in-loop -- one terminal at a time, so a sweep never runs many herdr-core processes at once.
			const { state, labels } = await core.get(terminal);
			const owner = hostedTerminalOwner(labels);

			if (state !== "finished" || owner === undefined || !isHostedOwnerGone(owner)) continue;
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

export async function handOffHostedTerminal(terminal: string, core: HostedTerminalCore = herdrCore) {
	if (!isLocalTerminal(terminal)) return;
	const owner = hostedTerminalOwner((await core.get(terminal)).labels);

	if (owner === undefined || !isHostedOwnerGone(owner)) return;
	const binary = findOnPath("herdr-core");

	if (!binary) throw new Error(`no herdr-core binary on PATH to remove terminal ${terminal} of gone owner ${owner}`);
	const labels = Object.entries(hostedOwnerLabels(owner)).map(([key, value]) => `${key}=${value}`);
	await core.startDetached(nodeScriptArgv(REAPER_PATH, [binary, terminal, String(REAPER_DEADLINE_MS), ...labels]));
}
