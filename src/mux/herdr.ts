import { execFile, type SpawnSyncReturns, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
	booleanField,
	type CliJson,
	type CliJsonObject,
	isCliJsonObject,
	numberField,
	parseCliJson,
	stringField,
} from "./cli-json.ts";
import {
	type HerdrCreatedTabSurface,
	type HerdrPane,
	type HerdrPaneLayout,
	type HerdrServerStatus,
	type HerdrTab,
	type HerdrWorkspace,
	parsePane,
	parsePaneLayout,
	parseTab,
	parseWorkspace,
} from "./herdr-records.ts";
import { defaultMuxRuntimeProbe } from "./runtime-probe.ts";

type HerdrProcessResult = SpawnSyncReturns<string>;

/** Failure shape of an `execFile` call made with utf8 encoding. */
const EXEC_FAILURE_SCHEMA = Type.Object({
	message: Type.String(),
	code: Type.Optional(Type.Union([Type.Number(), Type.String()])),
	stdout: Type.Optional(Type.String()),
	stderr: Type.Optional(Type.String()),
});

const execFileAsync = promisify(execFile);

class HerdrCommandError extends Error {
	readonly operation: string;
	readonly code?: string;

	constructor(operation: string, message: string, code?: string) {
		super(message);
		this.name = "HerdrCommandError";
		this.operation = operation;
		this.code = code;
	}
}

function trimForError(text: string): string {
	const trimmed = text.trim();

	if (trimmed.length <= 300) return trimmed;

	return `${trimmed.slice(0, 300)}…`;
}

function getOutput(result: HerdrProcessResult): string {
	return result.stdout.trim() || result.stderr.trim();
}

function parseHerdrJson(operation: string, output: string): CliJson {
	try {
		return parseCliJson(output);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(
			`Herdr ${operation} returned malformed JSON: ${message}; output: ${trimForError(output) || "(empty)"}`,
			{ cause: error },
		);
	}
}

function formatHerdrApiError(operation: string, error: CliJson | undefined, fallback: string): HerdrCommandError {
	if (!isCliJsonObject(error)) {
		return new HerdrCommandError(operation, `Herdr ${operation} failed: ${fallback}`);
	}

	const code = stringField(error, "code");
	const message = stringField(error, "message");

	if (code && message) {
		return new HerdrCommandError(operation, `Herdr ${operation} failed: ${code}: ${message}`, code);
	}

	if (message) {
		return new HerdrCommandError(operation, `Herdr ${operation} failed: ${message}`, code);
	}

	if (code) {
		return new HerdrCommandError(operation, `Herdr ${operation} failed: ${code}`, code);
	}

	return new HerdrCommandError(operation, `Herdr ${operation} failed: ${fallback}`);
}

function requireHerdrSpawn(operation: string, result: HerdrProcessResult): void {
	if (result.error) {
		throw new Error(`Herdr ${operation} failed to start: ${result.error.message}`);
	}
}

function throwHerdrExitCode(operation: string, status: number, detail: string, cause?: unknown): Error {
	const message = `Herdr ${operation} failed with exit code ${status}: ${detail}`;

	if (cause === undefined) return new Error(message);

	return new Error(message, { cause });
}

function throwHerdrApiError(operation: string, parsed: CliJson, fallback: string): void {
	if (!isCliJsonObject(parsed) || !("error" in parsed)) return;

	throw formatHerdrApiError(operation, parsed.error, fallback);
}

function parseHerdrCommandOutput(operation: string, result: HerdrProcessResult, output: string): CliJson {
	try {
		return parseHerdrJson(operation, output);
	} catch (error) {
		if (result.status && result.status !== 0) {
			throw throwHerdrExitCode(operation, result.status, trimForError(output), error);
		}

		throw error;
	}
}

function runHerdrJson(operation: string, args: string[]): CliJson {
	const result = spawnSync("herdr", args, { encoding: "utf8" });

	requireHerdrSpawn(operation, result);

	const output = getOutput(result);

	if (!output) {
		throw new Error(`Herdr ${operation} returned no JSON output`);
	}

	const parsed = parseHerdrCommandOutput(operation, result, output);

	throwHerdrApiError(operation, parsed, trimForError(output));

	if (result.status && result.status !== 0) {
		throw throwHerdrExitCode(operation, result.status, trimForError(output));
	}

	return parsed;
}

function runHerdrApi(operation: string, args: string[]): CliJsonObject {
	const envelope = runHerdrJson(operation, args);

	if (!isCliJsonObject(envelope)) {
		throw new Error(`Herdr ${operation} returned malformed API envelope`);
	}

	const result = envelope.result;

	if (!isCliJsonObject(result)) {
		throw new Error(`Herdr ${operation} returned malformed API envelope: missing result`);
	}

	return result;
}

function runHerdrText(operation: string, args: string[]): string {
	const result = spawnSync("herdr", args, { encoding: "utf8" });

	if (result.error) {
		throw new Error(`Herdr ${operation} failed to start: ${result.error.message}`);
	}

	if (result.status !== null && result.status !== 0) {
		throw new Error(`Herdr ${operation} failed with exit code ${result.status}: ${trimForError(getOutput(result))}`);
	}

	return result.stdout;
}

function runHerdrVoid(operation: string, args: string[]): void {
	// Herdr void commands such as pane run/send report success with exit code 0 and empty stdout.
	// Structured JSON output is optional here and exists only on failures or future CLI variants.
	const result = spawnSync("herdr", args, { encoding: "utf8" });

	requireHerdrSpawn(operation, result);

	const output = getOutput(result);

	if (output) {
		throwHerdrApiError(operation, parseHerdrCommandOutput(operation, result, output), trimForError(output));
	}

	if (result.status !== null && result.status !== 0) {
		throw throwHerdrExitCode(operation, result.status, trimForError(output) || "(empty)");
	}
}

async function runHerdrTextAsync(operation: string, args: string[]): Promise<string> {
	try {
		const { stdout } = await execFileAsync("herdr", args, {
			encoding: "utf8",
		});

		return stdout;
	} catch (error) {
		if (!Value.Check(EXEC_FAILURE_SCHEMA, error)) {
			throw new Error(`Herdr ${operation} failed: ${trimForError(String(error))}`, { cause: error });
		}

		if (error.code === "ENOENT") {
			throw new Error(`Herdr ${operation} failed to start: ${error.message}`, { cause: error });
		}

		const output = error.stdout?.trim() || error.stderr?.trim() || error.message;
		throw new Error(`Herdr ${operation} failed: ${trimForError(output)}`, { cause: error });
	}
}

function closeHerdrTabQuiet(tabId: string): void {
	try {
		closeHerdrTab(tabId);
	} catch {}
}

function parseCreatedTabSurface(result: CliJsonObject, operation: string): HerdrCreatedTabSurface {
	const tab = parseTab(result.tab, operation);

	try {
		return {
			tab,
			pane: parsePane(result.root_pane ?? result.pane, operation),
		};
	} catch (error) {
		closeHerdrTabQuiet(tab.tabId);
		throw error;
	}
}

function parseCreatedPane(result: CliJsonObject, operation: string): HerdrPane {
	return parsePane(result.pane, operation);
}

export function getHerdrServerStatus(): HerdrServerStatus {
	const value = runHerdrJson("status server", ["status", "server", "--json"]);

	if (!isCliJsonObject(value)) {
		throw new Error("Herdr status server returned malformed status record");
	}

	return {
		status: stringField(value, "status"),
		running: booleanField(value, "running") === true,
		compatible: booleanField(value, "compatible") === true,
		protocol: numberField(value, "protocol"),
		version: stringField(value, "version"),
		capabilities: isCliJsonObject(value.capabilities) ? value.capabilities : undefined,
	};
}

export function getHerdrCurrentPane(): HerdrPane {
	const result = runHerdrApi("pane current", ["pane", "current", "--current"]);

	return parsePane(result.pane, "pane current");
}

export function getHerdrPaneLayout(paneId?: string): HerdrPaneLayout {
	const args = ["pane", "layout", paneId ? "--pane" : "--current"];

	if (paneId) args.push(paneId);
	const result = runHerdrApi("pane layout", args);

	return parsePaneLayout(result.layout, "pane layout");
}

export function getHerdrTab(tabId: string): HerdrTab {
	const result = runHerdrApi("tab get", ["tab", "get", tabId]);

	return parseTab(result.tab, "tab get");
}

export function listHerdrTabs(workspaceId?: string): HerdrTab[] {
	const args = ["tab", "list"];

	if (workspaceId) args.push("--workspace", workspaceId);
	const result = runHerdrApi("tab list", args);
	const tabs = Array.isArray(result.tabs) ? result.tabs : [];

	return tabs.map((tab) => parseTab(tab, "tab list"));
}

export function getHerdrWorkspace(workspaceId: string): HerdrWorkspace {
	const result = runHerdrApi("workspace get", ["workspace", "get", workspaceId]);

	return parseWorkspace(result.workspace, "workspace get");
}

export function createHerdrTabSurface(options: {
	label: string;
	cwd: string;
	workspaceId?: string;
	focus?: boolean;
}): HerdrCreatedTabSurface {
	const args = ["tab", "create"];

	if (options.workspaceId) args.push("--workspace", options.workspaceId);
	args.push("--cwd", options.cwd, "--label", options.label);
	args.push(options.focus ? "--focus" : "--no-focus");
	const result = runHerdrApi("tab create", args);

	return parseCreatedTabSurface(result, "tab create");
}

export function splitHerdrPane(options: {
	paneId?: string;
	direction: "right" | "down";
	ratio?: number;
	cwd: string;
	focus?: boolean;
}): HerdrPane {
	const args = ["pane", "split"];

	if (options.paneId) args.push(options.paneId);
	else args.push("--current");
	args.push("--direction", options.direction);

	if (options.ratio !== undefined) args.push("--ratio", String(options.ratio));
	args.push("--cwd", options.cwd);
	args.push(options.focus ? "--focus" : "--no-focus");
	const result = runHerdrApi("pane split", args);

	return parseCreatedPane(result, "pane split");
}

export function runHerdrPaneCommand(paneId: string, command: string): void {
	runHerdrVoid("pane run", ["pane", "run", paneId, command]);
}

export function sendHerdrPaneEnter(paneId: string): void {
	runHerdrVoid("pane send-keys", ["pane", "send-keys", paneId, "Enter"]);
}

export function readHerdrPaneScreen(paneId: string, lines: number): string {
	// Recent output supports child completion polling even after output scrolls
	// out of the visible viewport, while still honoring the caller's line limit.
	return runHerdrText("pane read", [
		"pane",
		"read",
		paneId,
		"--source",
		"recent",
		"--lines",
		String(Math.max(1, lines)),
		"--format",
		"text",
	]);
}

export function readHerdrPaneScreenAsync(paneId: string, lines: number): Promise<string> {
	return runHerdrTextAsync("pane read", [
		"pane",
		"read",
		paneId,
		"--source",
		"recent",
		"--lines",
		String(Math.max(1, lines)),
		"--format",
		"text",
	]);
}

function isAlreadyClosedHerdrPane(error: HerdrCommandError): boolean {
	return error.code === "pane_not_found" || error.code === "not_found";
}

export function closeHerdrPane(paneId: string): void {
	try {
		runHerdrApi("pane close", ["pane", "close", paneId]);
	} catch (error) {
		if (error instanceof HerdrCommandError && isAlreadyClosedHerdrPane(error)) return;
		throw error;
	}
}

export function closeHerdrTab(tabId: string): void {
	runHerdrApi("tab close", ["tab", "close", tabId]);
}

export function renameHerdrPane(paneId: string, title: string): void {
	runHerdrApi("pane rename", ["pane", "rename", paneId, title]);
}

export function renameHerdrTab(tabId: string, title: string): void {
	runHerdrApi("tab rename", ["tab", "rename", tabId, title]);
}

export function renameHerdrWorkspace(workspaceId: string, title: string): void {
	runHerdrApi("workspace rename", ["workspace", "rename", workspaceId, title]);
}

/**
 * Whether Pi runs in a Herdr TUI pane. A reachable server is not enough: outside every Herdr pane, `herdr pane
 * current --current` still answers with the TUI's focused pane, so a stray server would capture children into a pane
 * Pi does not run in. Herdr marks its own panes with HERDR_ENV=1 and HERDR_PANE_ID, and the server must confirm that
 * pane as current (the predicate the work reporter in herdr-work.ts already uses).
 */
export function isHerdrRuntimeAvailable(
	hasCommand: (command: string) => boolean = (command) => defaultMuxRuntimeProbe.hasCommand(command),
): boolean {
	const paneId = process.env.HERDR_PANE_ID?.trim();

	if (process.env.HERDR_ENV !== "1" || !paneId || !hasCommand("herdr")) return false;

	try {
		const status = getHerdrServerStatus();

		if (!status.running || !status.compatible) return false;

		return getHerdrCurrentPane().paneId === paneId;
	} catch {
		return false;
	}
}

/** Bounded optional metadata/discovery call; CLI owns platform and inherited endpoint resolution. */
export async function runHerdrJsonAsync(args: string[], env: NodeJS.ProcessEnv): Promise<CliJsonObject> {
	const { stdout } = await execFileAsync(env.HERDR_BIN_PATH || "herdr", args, {
		encoding: "utf8",
		env,
		timeout: 2000,
		killSignal: "SIGKILL",
		windowsHide: true,
		maxBuffer: 1024 * 1024,
	});

	const reply = parseHerdrJson(args.slice(0, 2).join(" "), stdout);

	if (!isCliJsonObject(reply)) throw new Error("Malformed Herdr response");

	if (reply.error) throw formatHerdrApiError("metadata", reply.error, "request failed");

	return reply;
}
