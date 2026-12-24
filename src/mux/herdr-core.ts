import { execFile, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { promisify } from "node:util";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { isCliJsonObject, numberField, parseCliJson, stringField, type CliJsonObject } from "./cli-json.ts";
import { traceSubagentLaunch } from "../launch/process/trace.ts";
import type { ParentClosePolicy } from "../types.ts";
import { tailLines } from "./core.ts";
import { defaultMuxRuntimeProbe } from "./runtime-probe.ts";

const HERDR_CORE_BIN = "herdr-core";

const HERDR_APP_BIN = "herdr-app";

const CLI_TIMEOUT_MS = 10_000;

const APP_SPACE_LABEL = "herdr.space";

const APP_TAB_LABEL = "herdr.tab";

export const HOSTED_BACKGROUND_LABEL = "pi-subagents.background.v1";

export const HOSTED_OWNER_LABEL = "pi-subagents.owner.v1";

const CHILD_LABEL = "pi-subagents.child.v1";

const EXIT_NOT_FOUND = 3;

const EXIT_FINISHED = 11;

const MAX_PARENT_HOPS = 16;

const MAX_TERMINAL_NAME_LENGTH = 32;

const NAME_SUFFIX_BYTES = 3;

const NAME_ATTEMPTS = 3;

const TAB_RENAME_WAIT_MS = 3000;

const TAB_RENAME_POLL_MS = 200;

const EXEC_FAILURE_SCHEMA = Type.Object({
	message: Type.String(),
	code: Type.Optional(Type.Union([Type.Number(), Type.String()])),
	stderr: Type.Optional(Type.String()),
});

const EXEC_EXIT_SCHEMA = Type.Object({ code: Type.Number() });

const execFileAsync = promisify(execFile);

class HerdrCoreCommandError extends Error {
	readonly exitCode: number | undefined;

	readonly kind: string | undefined;

	constructor(program: string, operation: string, exitCode: number | undefined, detail: string, kind?: string) {
		super(`${program} ${operation} failed: ${detail}`);
		this.name = "HerdrCoreCommandError";
		this.exitCode = exitCode;
		this.kind = kind;
	}
}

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

export function hostedOwnerLabels() {
	return { [HOSTED_BACKGROUND_LABEL]: "1", [HOSTED_OWNER_LABEL]: `${process.pid}@${hostname()}` };
}

export function requireCallerTerminal() {
	const terminal = process.env.HC_TERMINAL_ID?.trim();

	if (!terminal) throw new Error("HC_TERMINAL_ID is not set: Pi is not running in a herdr-core terminal");

	return terminal;
}

function cliError(stderr: string) {
	try {
		const reply = parseCliJson(stderr.trim());

		return isCliJsonObject(reply) && isCliJsonObject(reply.error) ? reply.error : undefined;
	} catch {
		return undefined;
	}
}

function cliErrorDetail(stderr: string, fallback: string) {
	const text = stderr.trim();

	if (!text) return fallback;
	const error = cliError(text);

	return (error && stringField(error, "message")) ?? text;
}

function cliErrorKind(stderr: string) {
	const error = cliError(stderr);

	return error ? stringField(error, "kind") : undefined;
}

function runCli(program: string, operation: string, args: string[]) {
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

function runHerdrCoreJson(operation: string, args: string[]) {
	return parseHerdrCoreJsonReply(operation, runCli(HERDR_CORE_BIN, operation, args));
}

function positiveField(record: CliJsonObject, key: string) {
	const value = numberField(record, key);

	return value !== undefined && value > 0 ? value : undefined;
}

export function getHerdrCoreTerminal(terminal: string) {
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
	} satisfies HerdrCoreTerminal;
}

export function listHerdrCoreTerminalsInTab(tab: string) {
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
			if (!(error instanceof HerdrCoreCommandError && error.kind === "name_taken") || attempt >= NAME_ATTEMPTS) {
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
	const address = stringField(runHerdrCoreJson("run", args), "address");

	if (!address) throw new HerdrCoreCommandError(HERDR_CORE_BIN, "run", 0, "reply has no terminal address");

	return address;
}

export function sendHerdrCoreCommand(terminal: string, command: string) {
	if (command.length > 0) runCli(HERDR_CORE_BIN, `send ${terminal}`, ["send", terminal, command]);
	else runCli(HERDR_CORE_BIN, `keys ${terminal}`, ["keys", terminal, "enter"]);
}

function lastLines(text: string, count: number) {
	return tailLines(text.endsWith("\n") ? text.slice(0, -1) : text, count);
}

// WARNING: never read history here: herdr-core scrolls an idle full-screen child to read it, and the 1 s poll makes the pane stutter.
const SCREEN_ONLY_READ = ["--lines", "0"];

export function readHerdrCoreScreen(terminal: string, lines: number) {
	return lastLines(
		runCli(HERDR_CORE_BIN, `read ${terminal}`, ["read", terminal, ...SCREEN_ONLY_READ]),
		Math.max(1, lines),
	);
}

async function runHerdrCoreAsync(operation: string, args: string[]) {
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

export async function readHerdrCoreScreenAsync(terminal: string, lines: number) {
	return lastLines(
		await runHerdrCoreAsync(`read ${terminal}`, ["read", terminal, ...SCREEN_ONLY_READ]),
		Math.max(1, lines),
	);
}

function parseHerdrCoreJsonReply(operation: string, stdout: string) {
	let reply: ReturnType<typeof parseCliJson>;

	try {
		reply = parseCliJson(stdout);
	} catch {
		throw new HerdrCoreCommandError(HERDR_CORE_BIN, operation, 0, `malformed JSON: ${stdout.trim().slice(0, 200)}`);
	}

	if (!isCliJsonObject(reply)) throw new HerdrCoreCommandError(HERDR_CORE_BIN, operation, 0, "expected a JSON object");

	return reply;
}

export async function getHerdrCoreExitAsync(terminal: string) {
	const operation = `get ${terminal}`;
	const reply = parseHerdrCoreJsonReply(operation, await runHerdrCoreAsync(operation, ["get", terminal, "--json"]));

	return {
		state: stringField(reply, "state"),
		pid: positiveField(reply, "pid"),
		exitCode: numberField(reply, "exit_code") ?? null,
		signal: numberField(reply, "signal") ?? null,
	} satisfies HerdrCoreExit;
}

export async function runHerdrCoreJsonAsync(operation: string, args: string[]) {
	return parseHerdrCoreJsonReply(operation, await runHerdrCoreAsync(operation, args));
}

export function isHerdrCoreTerminalMissing(error: Error) {
	return error instanceof HerdrCoreCommandError && error.exitCode === EXIT_NOT_FOUND;
}

export async function removeHerdrCoreTerminalAsync(terminal: string) {
	try {
		await runHerdrCoreAsync(`rm ${terminal}`, ["rm", terminal]);
	} catch (error) {
		if (!(error instanceof Error && isHerdrCoreTerminalMissing(error))) throw error;
	}
}

export async function labelHerdrCoreTerminalAsync(terminal: string, assignments: string[]) {
	await runHerdrCoreAsync(`label ${terminal}`, ["label", terminal, ...assignments]);
}

function runHerdrCoreTolerating(operation: string, args: string[], exitCodes: readonly number[]) {
	try {
		runCli(HERDR_CORE_BIN, operation, args);
	} catch (error) {
		if (error instanceof HerdrCoreCommandError && error.exitCode !== undefined && exitCodes.includes(error.exitCode)) {
			return;
		}

		throw error;
	}
}

export function closeHerdrCoreTerminal(terminal: string) {
	runHerdrCoreTolerating(`kill ${terminal}`, ["kill", terminal], [EXIT_NOT_FOUND, EXIT_FINISHED]);
	runHerdrCoreTolerating(`rm ${terminal}`, ["rm", terminal], [EXIT_NOT_FOUND]);
}

function sleep(ms: number) {
	return new Promise((resolve) => setTimeout(resolve, ms).unref());
}

async function runHerdrAppAsync(args: string[]) {
	const { stdout } = await execFileAsync(HERDR_APP_BIN, args, {
		encoding: "utf8",
		timeout: CLI_TIMEOUT_MS,
		killSignal: "SIGKILL",
	});

	return stdout;
}

function listsAppTab(lsReply: string, tab: string) {
	const reply = parseCliJson(lsReply);
	const spaces = isCliJsonObject(reply) && Array.isArray(reply.spaces) ? reply.spaces : [];

	return spaces.some(
		(space) =>
			isCliJsonObject(space) &&
			Array.isArray(space.tabs) &&
			space.tabs.some((candidate) => isCliJsonObject(candidate) && stringField(candidate, "id") === tab),
	);
}

export async function nameHerdrAppTabWhenShown(tab: string, title: string) {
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
