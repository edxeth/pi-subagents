import { execFile, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { promisify } from "node:util";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { isCliJsonObject, numberField, parseCliJson, stringField, type CliJsonObject } from "./cli-json.ts";
import { traceSubagentLaunch } from "../launch/trace.ts";
import type { ParentClosePolicy } from "../types.ts";
import { tailLines } from "./core.ts";
import { defaultMuxRuntimeProbe } from "./runtime-probe.ts";

// herdr-core is the runtime under the Herdr app and the Herdr phone app. Its CLI is `hc`, but some window
// managers ship their own `hc`, so this backend calls the `herdr-core` binary the installer always provides.
const HERDR_CORE_BIN = "herdr-core";

const HERDR_APP_BIN = "herdr-app";

const CLI_TIMEOUT_MS = 10_000;

// Labels that place a herdr-core terminal in a Herdr app space and tab (herdr-app AGENTS.md, "Every terminal is a
// core terminal"). A child that carries its parent's labels gets a pane in the parent's tab.
const APP_SPACE_LABEL = "herdr.space";

const APP_TAB_LABEL = "herdr.tab";

/** Marks a terminal that hosts a background child, so `hc ls --label` finds every such terminal. */
export const HOSTED_BACKGROUND_LABEL = "pi-subagents.background.v1";

/**
 * The owner of a hosted terminal, `<pid>@<hostname>`: the Pi process that reads its output for the result and then
 * removes it. Set when the terminal starts and never changed; `src/mux/herdr-core-cleanup.ts` removes the terminals of
 * owners that are gone.
 */
export const HOSTED_OWNER_LABEL = "pi-subagents.owner.v1";

// hc exit codes for a terminal that no longer exists or has already exited.
const EXIT_NOT_FOUND = 3;

const EXIT_FINISHED = 11;

/** How far up the parent chain a terminal looks for an ancestor shown in the Herdr app; deeper trees are not expected. */
const MAX_PARENT_HOPS = 16;

/** hc terminal names: unique among live terminals, 1-32 characters of a-z 0-9 - _ (`hc run --help`). */
const MAX_TERMINAL_NAME_LENGTH = 32;

/** Random bytes in a child's name suffix (6 hex digits), and how often a start draws a new one after a name clash. */
const NAME_SUFFIX_BYTES = 3;

const NAME_ATTEMPTS = 3;

/** A new tab appears in the app only after the app adopts the labeled terminal, so a rename waits for it this long. */
const TAB_RENAME_WAIT_MS = 3000;

const TAB_RENAME_POLL_MS = 200;

/** Failure shape of an `execFile` call made with utf8 encoding. */
const EXEC_FAILURE_SCHEMA = Type.Object({
	message: Type.String(),
	code: Type.Optional(Type.Union([Type.Number(), Type.String()])),
	stderr: Type.Optional(Type.String()),
});

/** The same failure when the program ran and exited non-zero: `code` is its exit code (a string code means it never ran). */
const EXEC_EXIT_SCHEMA = Type.Object({ code: Type.Number() });

const execFileAsync = promisify(execFile);

class HerdrCoreCommandError extends Error {
	readonly exitCode: number | undefined;

	/** hc's error kind (`not_found`, `name_taken`, ...), when it reported one. */
	readonly kind: string | undefined;

	constructor(program: string, operation: string, exitCode: number | undefined, detail: string, kind?: string) {
		super(`${program} ${operation} failed: ${detail}`);
		this.name = "HerdrCoreCommandError";
		this.exitCode = exitCode;
		this.kind = kind;
	}
}

/** A Herdr app space and tab, as the labels that show a herdr-core terminal there name them. */
export interface AppTab {
	space: string;
	tab: string;
}

/** The facts of one terminal that placement reads. Sizes are the pane's while the app shows it, else hc's default. */
export interface HerdrCoreTerminal {
	address: string;
	parent: string | undefined;
	state: string | undefined;
	appTab: AppTab | undefined;
	cols: number | undefined;
	rows: number | undefined;
	/** The terminal program's pid, which is also its process group (the program leads the terminal's session). */
	pid: number | undefined;
}

/** How a terminal's program ended, once hc reports it finished. */
export interface HerdrCoreExit {
	state: string | undefined;
	/** The program's pid: a different one means the address now names another terminal. */
	pid: number | undefined;
	exitCode: number | null;
	/** The signal number that ended the program, when a signal did. */
	signal: number | null;
}

/** A child terminal to start under the caller's terminal. */
export interface HerdrCoreChildStart {
	/** Readable part of the hc terminal name; a unique suffix is added. */
	name: string;
	/** herdr-core ends a child with its parent's program unless it is started to outlive it. */
	parentClosePolicy: ParentClosePolicy;
	/** Where the Herdr app shows the child; none keeps it a sub-agent without a pane. */
	appTab: AppTab | undefined;
	/** Program and arguments; none starts the machine's shell. */
	argv?: string[];
	cwd?: string;
	/** Labels besides the app's placement labels, as `key` to `value`. */
	labels?: Readonly<Record<string, string>>;
}

/** The labels a hosted terminal starts with, naming this process as its owner. */
export function hostedOwnerLabels() {
	return { [HOSTED_BACKGROUND_LABEL]: "1", [HOSTED_OWNER_LABEL]: `${process.pid}@${hostname()}` };
}

/** The terminal this Pi runs in, as herdr-core names it. */
export function requireCallerTerminal(): string {
	const terminal = process.env.HC_TERMINAL_ID?.trim();

	if (!terminal) throw new Error("HC_TERMINAL_ID is not set: Pi is not running in a herdr-core terminal");

	return terminal;
}

/** hc and herdr-app print errors as `{error: {kind, message, hint}}` on stderr; the error object, when it is one. */
function cliError(stderr: string): CliJsonObject | undefined {
	try {
		const reply = parseCliJson(stderr.trim());

		return isCliJsonObject(reply) && isCliJsonObject(reply.error) ? reply.error : undefined;
	} catch {
		// Not JSON: there is no error object.
		return undefined;
	}
}

/** The message of a CLI error, else its raw text. */
function cliErrorDetail(stderr: string, fallback: string): string {
	const text = stderr.trim();

	if (!text) return fallback;
	const error = cliError(text);

	return (error && stringField(error, "message")) ?? text;
}

function cliErrorKind(stderr: string): string | undefined {
	const error = cliError(stderr);

	return error ? stringField(error, "kind") : undefined;
}

function runCli(program: string, operation: string, args: string[]): string {
	const result = spawnSync(program, args, { encoding: "utf8", timeout: CLI_TIMEOUT_MS, killSignal: "SIGKILL" });

	if (result.error) throw new HerdrCoreCommandError(program, operation, undefined, result.error.message);

	if (result.status !== 0) {
		const exit = result.status ?? undefined;

		throw new HerdrCoreCommandError(
			program,
			operation,
			exit,
			cliErrorDetail(result.stderr, `exit ${result.status ?? result.signal}`),
			cliErrorKind(result.stderr),
		);
	}

	return result.stdout;
}

function runHerdrCoreJson(operation: string, args: string[]): CliJsonObject {
	return parseHerdrCoreJsonReply(operation, runCli(HERDR_CORE_BIN, operation, args));
}

function positiveField(record: CliJsonObject, key: string): number | undefined {
	const value = numberField(record, key);

	return value !== undefined && value > 0 ? value : undefined;
}

export function getHerdrCoreTerminal(terminal: string): HerdrCoreTerminal {
	const reply = runHerdrCoreJson(`get ${terminal}`, ["get", terminal, "--json"]);
	const labels = isCliJsonObject(reply.labels) ? reply.labels : {};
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
	};
}

/** The live terminals that carry a Herdr app tab's label: the panes of that tab, whoever started them. */
export function listHerdrCoreTerminalsInTab(tab: string): string[] {
	const reply = runHerdrCoreJson(`ls --label ${APP_TAB_LABEL}=${tab}`, [
		"ls",
		"--json",
		"--label",
		`${APP_TAB_LABEL}=${tab}`,
	]);

	const terminals = Array.isArray(reply.terminals) ? reply.terminals : [];

	return terminals.flatMap((terminal) => {
		const address = isCliJsonObject(terminal) ? stringField(terminal, "address") : undefined;

		return address ? [address] : [];
	});
}

/**
 * The nearest terminal, from the caller up its parent chain, that the Herdr app shows in a tab. A child of a hidden
 * terminal (a background child's own child) belongs where its nearest shown ancestor is. Undefined when no ancestor
 * is shown: the chain ends, loops, or is deeper than MAX_PARENT_HOPS.
 */
export function findShownAncestor(caller: string): HerdrCoreTerminal | undefined {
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

/** A unique hc name for a child: the readable part, lowercased and limited to hc's characters, then a random suffix. */
function childTerminalName(name: string): string {
	const suffix = `-${randomBytes(NAME_SUFFIX_BYTES).toString("hex")}`;

	const readable = name
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, MAX_TERMINAL_NAME_LENGTH - suffix.length - "pi-".length)
		.replace(/-+$/, "");

	return `pi-${readable || "child"}${suffix}`;
}

/**
 * Start a terminal as a child of the caller. herdr-core lists it under its parent (desktop and phone apps), and app
 * labels give it a pane in that tab. `--no-notify` keeps herdr-core from typing its own notes into the parent:
 * pi-subagents routes results itself. A `continue` child must survive its parent's program (README "Parent shutdown
 * policy"), which herdr-core allows only with `--outlive-parent`.
 */
export function startHerdrCoreChild(start: HerdrCoreChildStart): string {
	for (let attempt = 1; ; attempt++) {
		try {
			return runHerdrCoreChild(start, childTerminalName(start.name));
		} catch (error) {
			// Names are unique among live terminals; another terminal holds this one, so draw another suffix.
			if (!(error instanceof HerdrCoreCommandError && error.kind === "name_taken") || attempt >= NAME_ATTEMPTS) {
				throw error;
			}
		}
	}
}

function runHerdrCoreChild(start: HerdrCoreChildStart, name: string): string {
	const parent = requireCallerTerminal();
	const args = ["run", "--bg", "--json", "--no-notify", "--parent", parent, "--name", name];

	if (start.parentClosePolicy === "continue") args.push("--outlive-parent");

	if (start.appTab) {
		args.push("--label", `${APP_SPACE_LABEL}=${start.appTab.space}`, "--label", `${APP_TAB_LABEL}=${start.appTab.tab}`);
	}

	for (const [key, value] of Object.entries(start.labels ?? {})) args.push("--label", `${key}=${value}`);

	if (start.cwd) args.push("--cwd", start.cwd);

	if (start.argv?.length) args.push("--", ...start.argv);
	const address = stringField(runHerdrCoreJson("run", args), "address");

	if (!address) throw new HerdrCoreCommandError(HERDR_CORE_BIN, "run", 0, "reply has no terminal address");

	return address;
}

export function sendHerdrCoreCommand(terminal: string, command: string): void {
	if (command.length > 0) runCli(HERDR_CORE_BIN, `send ${terminal}`, ["send", terminal, command]);
	else runCli(HERDR_CORE_BIN, `keys ${terminal}`, ["keys", terminal, "enter"]);
}

/**
 * The last `count` lines of a screen read. Only the output's final newline is dropped: it ends the last line rather
 * than starting another. A blank line before it is a real screen line and counts.
 */
function lastLines(text: string, count: number): string {
	return tailLines(text.endsWith("\n") ? text.slice(0, -1) : text, count);
}

export function readHerdrCoreScreen(terminal: string, lines: number): string {
	const count = Math.max(1, lines);

	return lastLines(runCli(HERDR_CORE_BIN, `read ${terminal}`, ["read", terminal, "--lines", String(count)]), count);
}

/** Run herdr-core without blocking the event loop; failures carry the exit code and herdr-core's own message. */
async function runHerdrCoreAsync(operation: string, args: string[]): Promise<string> {
	try {
		const { stdout } = await execFileAsync(HERDR_CORE_BIN, args, {
			encoding: "utf8",
			timeout: CLI_TIMEOUT_MS,
			killSignal: "SIGKILL",
		});

		return stdout;
	} catch (error) {
		if (!Value.Check(EXEC_FAILURE_SCHEMA, error)) {
			throw new HerdrCoreCommandError(HERDR_CORE_BIN, operation, undefined, String(error));
		}

		const exit = Value.Check(EXEC_EXIT_SCHEMA, error) ? error.code : undefined;

		throw new HerdrCoreCommandError(
			HERDR_CORE_BIN,
			operation,
			exit,
			cliErrorDetail(error.stderr ?? "", error.message),
			cliErrorKind(error.stderr ?? ""),
		);
	}
}

export async function readHerdrCoreScreenAsync(terminal: string, lines: number): Promise<string> {
	const count = Math.max(1, lines);

	return lastLines(await runHerdrCoreAsync(`read ${terminal}`, ["read", terminal, "--lines", String(count)]), count);
}

function parseHerdrCoreJsonReply(operation: string, stdout: string): CliJsonObject {
	let reply: ReturnType<typeof parseCliJson>;

	try {
		reply = parseCliJson(stdout);
	} catch {
		throw new HerdrCoreCommandError(HERDR_CORE_BIN, operation, 0, `malformed JSON: ${stdout.trim().slice(0, 200)}`);
	}

	if (!isCliJsonObject(reply)) throw new HerdrCoreCommandError(HERDR_CORE_BIN, operation, 0, "expected a JSON object");

	return reply;
}

export async function getHerdrCoreExitAsync(terminal: string): Promise<HerdrCoreExit> {
	const operation = `get ${terminal}`;
	const reply = parseHerdrCoreJsonReply(operation, await runHerdrCoreAsync(operation, ["get", terminal, "--json"]));

	return {
		state: stringField(reply, "state"),
		pid: positiveField(reply, "pid"),
		exitCode: numberField(reply, "exit_code") ?? null,
		signal: numberField(reply, "signal") ?? null,
	};
}

/** Run herdr-core without blocking the event loop and parse its JSON reply. */
export async function runHerdrCoreJsonAsync(operation: string, args: string[]): Promise<CliJsonObject> {
	return parseHerdrCoreJsonReply(operation, await runHerdrCoreAsync(operation, args));
}

/** Whether a failed herdr-core call says the terminal does not exist (removed, or never there). */
export function isHerdrCoreTerminalMissing(error: Error): boolean {
	return error instanceof HerdrCoreCommandError && error.exitCode === EXIT_NOT_FOUND;
}

/** Remove a finished terminal; one already removed is fine. */
export async function removeHerdrCoreTerminalAsync(terminal: string): Promise<void> {
	try {
		await runHerdrCoreAsync(`rm ${terminal}`, ["rm", terminal]);
	} catch (error) {
		if (!(error instanceof Error && isHerdrCoreTerminalMissing(error))) throw error;
	}
}

/** Set labels on a terminal: each assignment is `key=value`, and `key=` removes that label. */
export async function labelHerdrCoreTerminalAsync(terminal: string, assignments: string[]): Promise<void> {
	await runHerdrCoreAsync(`label ${terminal}`, ["label", terminal, ...assignments]);
}

/** Run a herdr-core command, treating the listed exit codes as success: the terminal is already in the wanted state. */
function runHerdrCoreTolerating(operation: string, args: string[], exitCodes: readonly number[]): void {
	try {
		runCli(HERDR_CORE_BIN, operation, args);
	} catch (error) {
		if (error instanceof HerdrCoreCommandError && error.exitCode !== undefined && exitCodes.includes(error.exitCode)) {
			return;
		}

		throw error;
	}
}

/** End the terminal's program, then remove the finished terminal so it leaves the app and `hc ls`. */
export function closeHerdrCoreTerminal(terminal: string): void {
	runHerdrCoreTolerating(`kill ${terminal}`, ["kill", terminal], [EXIT_NOT_FOUND, EXIT_FINISHED]);
	runHerdrCoreTolerating(`rm ${terminal}`, ["rm", terminal], [EXIT_NOT_FOUND]);
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms).unref());
}

async function runHerdrAppAsync(args: string[]): Promise<string> {
	const { stdout } = await execFileAsync(HERDR_APP_BIN, args, {
		encoding: "utf8",
		timeout: CLI_TIMEOUT_MS,
		killSignal: "SIGKILL",
	});

	return stdout;
}

/** Whether `herdr-app ls` lists a tab with this id in any space. */
function listsAppTab(lsReply: string, tab: string): boolean {
	const reply = parseCliJson(lsReply);
	const spaces = isCliJsonObject(reply) && Array.isArray(reply.spaces) ? reply.spaces : [];

	return spaces.some(
		(space) =>
			isCliJsonObject(space) &&
			Array.isArray(space.tabs) &&
			space.tabs.some((candidate) => isCliJsonObject(candidate) && stringField(candidate, "id") === tab),
	);
}

/**
 * Give a tab a child's title once the app shows it. Renaming needs the desktop window: from the phone alone, or
 * without `herdr-app`, the tab keeps the app's own name (its number). Best effort by design, as a missing title
 * never affects the child, so the outcome goes to the launch trace and the promise never rejects.
 */
export async function nameHerdrAppTabWhenShown(tab: string, title: string): Promise<void> {
	if (!defaultMuxRuntimeProbe.hasCommand(HERDR_APP_BIN)) {
		traceSubagentLaunch("herdr-core.tab-title-skipped", { tab, reason: `${HERDR_APP_BIN} is not on PATH` });

		return;
	}

	try {
		const deadline = Date.now() + TAB_RENAME_WAIT_MS;

		// oxlint-disable-next-line no-await-in-loop -- each look follows the previous one: the app adopts the tab asynchronously.
		while (!listsAppTab(await runHerdrAppAsync(["ls"]), tab)) {
			if (Date.now() >= deadline) throw new Error(`the app did not show tab ${tab} within ${TAB_RENAME_WAIT_MS} ms`);
			// oxlint-disable-next-line no-await-in-loop -- the poll interval itself.
			await sleep(TAB_RENAME_POLL_MS);
		}

		await runHerdrAppAsync(["do", "tab.rename", "--id", tab, "--name", title]);
	} catch (error) {
		traceSubagentLaunch("herdr-core.tab-title-failed", {
			tab,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}
