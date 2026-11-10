import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { isCliJsonObject, parseCliJson, stringField, type CliJsonObject } from "./cli-json.ts";
import type { ParentClosePolicy } from "../types.ts";
import { tailLines } from "./core.ts";

// herdr-core is the runtime under the Herdr app and the Herdr phone app. Its CLI is `hc`, but some window
// managers ship their own `hc`, so this backend calls the `herdr-core` binary the installer always provides.
const HERDR_CORE_BIN = "herdr-core";

const HERDR_APP_BIN = "herdr-app";

const CLI_TIMEOUT_MS = 10_000;

// Labels that place a herdr-core terminal in a Herdr app space and tab (herdr-app AGENTS.md, "Every terminal is a
// core terminal"). A child that carries its parent's labels gets a pane in the parent's tab.
const APP_SPACE_LABEL = "herdr.space";

const APP_TAB_LABEL = "herdr.tab";

// hc exit codes for a terminal that no longer exists or has already exited.
const EXIT_NOT_FOUND = 3;

const EXIT_FINISHED = 11;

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

	constructor(program: string, operation: string, exitCode: number | undefined, detail: string) {
		super(`${program} ${operation} failed: ${detail}`);
		this.name = "HerdrCoreCommandError";
		this.exitCode = exitCode;
	}
}

/** Where a herdr-core terminal is shown in the Herdr app; both absent when it is not shown there. */
interface AppPlacement {
	space: string | undefined;
	tab: string | undefined;
}

/** The child's lifetime: herdr-core ends a child with its parent unless the child is started to outlive it. */
export interface HerdrCoreSurfaceOptions {
	parentClosePolicy: ParentClosePolicy;
}

interface ShownAppPlacement {
	space: string;
	tab: string;
}

/** The terminal this Pi runs in, as herdr-core names it. */
function requireCallerTerminal(): string {
	const terminal = process.env.HC_TERMINAL_ID?.trim();

	if (!terminal) throw new Error("HC_TERMINAL_ID is not set: Pi is not running in a herdr-core terminal");

	return terminal;
}

/** hc and herdr-app print errors as `{error: {kind, message, hint}}` on stderr; report the message, else the raw text. */
function cliErrorDetail(stderr: string, fallback: string): string {
	const text = stderr.trim();

	if (!text) return fallback;

	try {
		const reply = parseCliJson(text);

		if (isCliJsonObject(reply) && isCliJsonObject(reply.error)) return stringField(reply.error, "message") ?? text;
	} catch {
		// Not JSON: the raw text is the detail.
	}

	return text;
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
		);
	}

	return result.stdout;
}

function runHerdrCoreJson(operation: string, args: string[]): CliJsonObject {
	const stdout = runCli(HERDR_CORE_BIN, operation, args);
	let reply: ReturnType<typeof parseCliJson>;

	try {
		reply = parseCliJson(stdout);
	} catch {
		throw new HerdrCoreCommandError(HERDR_CORE_BIN, operation, 0, `malformed JSON: ${stdout.trim().slice(0, 200)}`);
	}

	if (!isCliJsonObject(reply)) throw new HerdrCoreCommandError(HERDR_CORE_BIN, operation, 0, "expected a JSON object");

	return reply;
}

function appPlacement(terminal: string): AppPlacement {
	const reply = runHerdrCoreJson(`get ${terminal}`, ["get", terminal, "--json"]);
	const labels = isCliJsonObject(reply.labels) ? reply.labels : {};

	return { space: stringField(labels, APP_SPACE_LABEL), tab: stringField(labels, APP_TAB_LABEL) };
}

/**
 * Start a shell terminal as a child of the caller. herdr-core lists it under its parent (desktop and phone apps), and,
 * when the caller is shown in a Herdr app tab, the copied labels give it a pane there. `--no-notify` keeps herdr-core
 * from typing its own notes into the parent: pi-subagents routes results itself. A `continue` child must survive its
 * parent's program (README "Parent shutdown policy"), which herdr-core allows only with `--outlive-parent`.
 */
export function createHerdrCoreSurface(options: HerdrCoreSurfaceOptions): string {
	const parent = requireCallerTerminal();
	const { space, tab } = appPlacement(parent);
	const args = ["run", "--bg", "--json", "--no-notify", "--parent", parent];

	if (options.parentClosePolicy === "continue") args.push("--outlive-parent");

	if (space && tab) args.push("--label", `${APP_SPACE_LABEL}=${space}`, "--label", `${APP_TAB_LABEL}=${tab}`);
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

		throw new HerdrCoreCommandError(HERDR_CORE_BIN, operation, exit, cliErrorDetail(error.stderr ?? "", error.message));
	}
}

export async function readHerdrCoreScreenAsync(terminal: string, lines: number): Promise<string> {
	const count = Math.max(1, lines);

	return lastLines(await runHerdrCoreAsync(`read ${terminal}`, ["read", terminal, "--lines", String(count)]), count);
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

function requireCallerAppPlacement(): ShownAppPlacement {
	const terminal = requireCallerTerminal();
	const { space, tab } = appPlacement(terminal);

	if (!space || !tab) throw new Error(`herdr-core terminal ${terminal} is not shown in a Herdr app tab`);

	return { space, tab };
}

export function renameHerdrCoreTab(title: string): void {
	const { tab } = requireCallerAppPlacement();

	runCli(HERDR_APP_BIN, "tab.rename", ["do", "tab.rename", "--id", tab, "--name", title]);
}

export function renameHerdrCoreSpace(title: string): void {
	const { space } = requireCallerAppPlacement();

	runCli(HERDR_APP_BIN, "space.rename", ["do", "space.rename", "--id", space, "--name", title]);
}
