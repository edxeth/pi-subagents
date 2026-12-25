import { randomBytes } from "node:crypto";
import type { ParentClosePolicy } from "../types.ts";
import { callerTerminal } from "./core.ts";
import { isJsonObject, type JsonObject, readJsonNumber } from "../session/session-json.ts";
import { HerdrCliError, runCli, runCliAsync, runCliJson, runCliJsonAsync, stringField } from "./herdr-cli.ts";

const APP_SPACE_LABEL = "herdr.space";

const APP_TAB_LABEL = "herdr.tab";

const CHILD_LABEL = "pi-subagents.child.v1";

const EXIT_NOT_FOUND = 3;

const EXIT_FINISHED = 11;

const MAX_PARENT_HOPS = 16;

const MAX_TERMINAL_NAME_LENGTH = 32;

const NAME_SUFFIX_BYTES = 3;

const NAME_ATTEMPTS = 3;

export interface AppTab {
	space: string;
	tab: string;
}

export interface HerdrCoreTerminal {
	address: string;
	parent: string | undefined;
	state: string | undefined;
	appTab: AppTab | undefined;
	cols: number | undefined;
	rows: number | undefined;
	pid: number | undefined;
}

interface HerdrCoreExit {
	state: string | undefined;
	pid: number | undefined;
	exitCode: number | null;
	signal: number | null;
}

export interface HerdrCoreChildStart {
	name: string;
	parentClosePolicy: ParentClosePolicy;
	appTab: AppTab | undefined;
	argv?: string[];
	cwd?: string;
	labels?: Readonly<Record<string, string>>;
}

export function requireCallerTerminal() {
	const terminal = callerTerminal();

	if (!terminal) throw new Error("HC_TERMINAL_ID is not set: Pi is not running in a herdr-core terminal");

	return terminal;
}

function positiveField(record: JsonObject, key: string) {
	const value = readJsonNumber(record[key]);

	return value !== undefined && value > 0 ? value : undefined;
}

export function getHerdrCoreTerminal(terminal: string) {
	const reply = runCliJson("herdr-core", `get ${terminal}`, ["get", terminal, "--json"]);
	const labels = isJsonObject(reply.labels) ? reply.labels : {};
	const space = stringField(labels, APP_SPACE_LABEL);
	const tab = stringField(labels, APP_TAB_LABEL);

	return {
		address: stringField(reply, "address") ?? terminal,
		parent: stringField(reply, "parent"),
		state: stringField(reply, "state"),
		appTab: space && tab ? { space, tab } : undefined,
		cols: positiveField(reply, "cols"),
		rows: positiveField(reply, "rows"),
		pid: positiveField(reply, "pid"),
	} satisfies HerdrCoreTerminal;
}

export function listHerdrCoreTerminalsInTab(tab: string) {
	const filter = `${APP_TAB_LABEL}=${tab}`;
	const reply = runCliJson("herdr-core", `ls --label ${filter}`, ["ls", "--json", "--label", filter]);
	const terminals = Array.isArray(reply.terminals) ? reply.terminals : [];

	return terminals.flatMap((terminal) => {
		const address = isJsonObject(terminal) ? stringField(terminal, "address") : undefined;

		return address ? [address] : [];
	});
}

export function findShownAncestor(caller: string) {
	const visited = new Set<string>();
	let address: string | undefined = caller;

	while (address && !visited.has(address) && visited.size < MAX_PARENT_HOPS) {
		visited.add(address);
		const terminal = getHerdrCoreTerminal(address);

		if (terminal.appTab) return terminal;
		address = terminal.parent;
	}

	return undefined;
}

function childTerminalName(name: string) {
	const suffix = `-${randomBytes(NAME_SUFFIX_BYTES).toString("hex")}`;

	const readable = name
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, MAX_TERMINAL_NAME_LENGTH - suffix.length - "pi-".length)
		.replace(/-+$/, "");

	return `pi-${readable || "child"}${suffix}`;
}

export function startHerdrCoreChild(start: HerdrCoreChildStart) {
	for (let attempt = 1; ; attempt++) {
		try {
			return runHerdrCoreChild(start, childTerminalName(start.name));
		} catch (error) {
			if (!(error instanceof HerdrCliError && error.kind === "name_taken") || attempt >= NAME_ATTEMPTS) {
				throw error;
			}
		}
	}
}

function runHerdrCoreChild(start: HerdrCoreChildStart, name: string) {
	const parent = requireCallerTerminal();
	const args = ["run", "--bg", "--json", "--no-notify", "--parent", parent, "--name", name];

	if (start.parentClosePolicy === "continue") args.push("--outlive-parent");

	args.push("--label", `${CHILD_LABEL}=1`);

	if (start.appTab) {
		args.push("--label", `${APP_SPACE_LABEL}=${start.appTab.space}`, "--label", `${APP_TAB_LABEL}=${start.appTab.tab}`);
	}

	for (const [key, value] of Object.entries(start.labels ?? {})) args.push("--label", `${key}=${value}`);

	if (start.cwd) args.push("--cwd", start.cwd);

	if (start.argv?.length) args.push("--", ...start.argv);
	const address = stringField(runCliJson("herdr-core", "run", args), "address");

	if (!address) throw new HerdrCliError("herdr-core", "run", 0, "reply has no terminal address");

	return address;
}

export function sendHerdrCoreCommand(terminal: string, command: string) {
	runCli("herdr-core", `send ${terminal}`, ["send", terminal, command]);
}

// WARNING: never read history here: herdr-core scrolls an idle full-screen child to read it, and the 1 s poll makes the pane stutter.
const SCREEN_ONLY_READ = ["--lines", "0"];

export async function readHerdrCoreScreenAsync(terminal: string, lines: number) {
	const screen = await runCliAsync("herdr-core", `read ${terminal}`, ["read", terminal, ...SCREEN_ONLY_READ]);

	return screen.replace(/\n$/, "").split("\n").slice(-lines).join("\n");
}

export async function getHerdrCoreExitAsync(terminal: string) {
	const reply = await runCliJsonAsync("herdr-core", `get ${terminal}`, ["get", terminal, "--json"]);

	return {
		state: stringField(reply, "state"),
		pid: positiveField(reply, "pid"),
		exitCode: readJsonNumber(reply.exit_code) ?? null,
		signal: readJsonNumber(reply.signal) ?? null,
	} satisfies HerdrCoreExit;
}

export function isHerdrCoreTerminalMissing(error: Error) {
	return error instanceof HerdrCliError && error.exitCode === EXIT_NOT_FOUND;
}

export async function removeHerdrCoreTerminalAsync(terminal: string) {
	try {
		await runCliAsync("herdr-core", `rm ${terminal}`, ["rm", terminal]);
	} catch (error) {
		if (!(error instanceof Error && isHerdrCoreTerminalMissing(error))) throw error;
	}
}

export async function labelHerdrCoreTerminalAsync(terminal: string, assignments: string[]) {
	await runCliAsync("herdr-core", `label ${terminal}`, ["label", terminal, ...assignments]);
}

function runTolerating(operation: string, args: string[], exitCodes: readonly number[]) {
	try {
		runCli("herdr-core", operation, args);
	} catch (error) {
		if (!(error instanceof HerdrCliError && error.exitCode !== undefined && exitCodes.includes(error.exitCode))) {
			throw error;
		}
	}
}

export function closeHerdrCoreTerminal(terminal: string) {
	runTolerating(`kill ${terminal}`, ["kill", terminal], [EXIT_NOT_FOUND, EXIT_FINISHED]);
	runTolerating(`rm ${terminal}`, ["rm", terminal], [EXIT_NOT_FOUND]);
}
