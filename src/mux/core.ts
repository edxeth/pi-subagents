import { execFile, execFileSync } from "node:child_process";
import { basename } from "node:path";
import { promisify } from "node:util";
import { isHerdrRuntimeAvailable } from "./herdr.ts";
import { defaultMuxRuntimeProbe } from "./runtime-probe.ts";

export const execFileAsync = promisify(execFile);

export type MuxBackend = "cmux" | "tmux" | "zellij" | "wezterm" | "herdr" | "herdr-core";

function hasCommand(command: string): boolean {
	return defaultMuxRuntimeProbe.hasCommand(command);
}

function muxPreference(): MuxBackend | null {
	const pref = (process.env.PI_SUBAGENT_MUX ?? "").trim().toLowerCase();

	if (
		pref === "cmux" ||
		pref === "tmux" ||
		pref === "zellij" ||
		pref === "wezterm" ||
		pref === "herdr" ||
		pref === "herdr-core"
	) {
		return pref;
	}

	return null;
}

function isCmuxRuntimeAvailable(): boolean {
	return !!process.env.CMUX_SOCKET_PATH && hasCommand("cmux");
}

function isTmuxRuntimeAvailable(): boolean {
	return !!process.env.TMUX && hasCommand("tmux");
}

function isZellijRuntimeAvailable(): boolean {
	return !!(process.env.ZELLIJ || process.env.ZELLIJ_SESSION_NAME) && hasCommand("zellij");
}

function isWezTermRuntimeAvailable(): boolean {
	return !!process.env.WEZTERM_UNIX_SOCKET && hasCommand("wezterm");
}

function isHerdrMuxRuntimeAvailable(): boolean {
	return isHerdrRuntimeAvailable(hasCommand);
}

/** A herdr-core terminal sets HC_TERMINAL_ID. The backend calls `herdr-core`: some window managers ship another `hc`. */
function isHerdrCoreRuntimeAvailable(): boolean {
	return !!process.env.HC_TERMINAL_ID?.trim() && hasCommand("herdr-core");
}

/**
 * Each other backend's runtime variable. Set inside a herdr-core terminal, it means Pi runs in that multiplexer, which
 * is nearer to Pi than herdr-core, so that backend keeps priority.
 */
const OTHER_MUX_RUNTIME_ENV_KEYS = [
	"HERDR_PANE_ID",
	"CMUX_SOCKET_PATH",
	"TMUX",
	"ZELLIJ",
	"ZELLIJ_SESSION_NAME",
	"WEZTERM_UNIX_SOCKET",
] as const;

function hasOtherMuxRuntimeEnv(): boolean {
	return OTHER_MUX_RUNTIME_ENV_KEYS.some((key) => !!process.env[key]);
}

export function isCmuxAvailable(): boolean {
	return isCmuxRuntimeAvailable();
}

export function isTmuxAvailable(): boolean {
	return isTmuxRuntimeAvailable();
}

export function isZellijAvailable(): boolean {
	return isZellijRuntimeAvailable();
}

export function isHerdrAvailable(): boolean {
	return isHerdrMuxRuntimeAvailable();
}

export function getMuxBackend(): MuxBackend | null {
	const pref = muxPreference();

	if (pref === "cmux") return isCmuxRuntimeAvailable() ? "cmux" : null;

	if (pref === "tmux") return isTmuxRuntimeAvailable() ? "tmux" : null;

	if (pref === "zellij") return isZellijRuntimeAvailable() ? "zellij" : null;

	if (pref === "wezterm") return isWezTermRuntimeAvailable() ? "wezterm" : null;

	if (pref === "herdr") return isHerdrMuxRuntimeAvailable() ? "herdr" : null;

	if (pref === "herdr-core") return isHerdrCoreRuntimeAvailable() ? "herdr-core" : null;

	// Outside a Herdr pane, `herdr pane current --current` still answers with the TUI's focused pane, so the Herdr check
	// passes anywhere on a machine that runs a Herdr TUI server. In a herdr-core terminal, Herdr TUI therefore counts only
	// when its own pane variable says Pi runs in one.
	const inHerdrCore = isHerdrCoreRuntimeAvailable();

	if (inHerdrCore && !hasOtherMuxRuntimeEnv()) return "herdr-core";

	if ((!inHerdrCore || !!process.env.HERDR_PANE_ID) && isHerdrMuxRuntimeAvailable()) return "herdr";

	if (isCmuxRuntimeAvailable()) return "cmux";

	if (isTmuxRuntimeAvailable()) return "tmux";

	if (isZellijRuntimeAvailable()) return "zellij";

	if (isWezTermRuntimeAvailable()) return "wezterm";

	if (inHerdrCore) return "herdr-core";

	return null;
}

/**
 * Whether getMuxBackend() chooses herdr-core, decided without probing the Herdr TUI CLI, which runs `herdr` with no
 * timeout. In a herdr-core terminal Herdr TUI competes only when HERDR_PANE_ID is set; that case answers false and
 * leaves Herdr TUI's own bounded checks to the caller.
 */
export function isHerdrCoreBackendSelected(): boolean {
	const pref = muxPreference();

	if (pref) return pref === "herdr-core" && isHerdrCoreRuntimeAvailable();

	if (!isHerdrCoreRuntimeAvailable()) return false;

	if (!hasOtherMuxRuntimeEnv()) return true;

	if (process.env.HERDR_PANE_ID) return false;

	return !(
		isCmuxRuntimeAvailable() ||
		isTmuxRuntimeAvailable() ||
		isZellijRuntimeAvailable() ||
		isWezTermRuntimeAvailable()
	);
}

export function isMuxAvailable(): boolean {
	return getMuxBackend() !== null;
}

export function muxSetupHint(): string {
	const pref = muxPreference();

	if (pref === "cmux") return "Start pi inside cmux (`cmux pi`).";

	if (pref === "tmux") {
		return "Start pi inside tmux (`tmux new -A -s pi 'pi'`).";
	}

	if (pref === "zellij") {
		return "Start pi inside zellij (`zellij --session pi`, then run `pi`).";
	}

	if (pref === "wezterm") return "Start pi inside WezTerm.";

	if (pref === "herdr") return "Start pi inside Herdr (`herdr`, then run `pi`).";

	if (pref === "herdr-core") return "Start pi in a herdr-core terminal (a Herdr app pane, or `hc run pi`).";

	return "Start pi inside Herdr (`herdr`, then run `pi`), a herdr-core terminal (a Herdr app pane, or `hc run pi`), cmux (`cmux pi`), tmux (`tmux new -A -s pi 'pi'`), zellij (`zellij --session pi`, then run `pi`), or WezTerm.";
}

export function requireMuxBackend(): MuxBackend {
	const backend = getMuxBackend();

	if (!backend) {
		throw new Error(`No supported terminal multiplexer found. ${muxSetupHint()}`);
	}

	return backend;
}

export function isFishShell(): boolean {
	const shell = process.env.SHELL ?? "";

	return basename(shell) === "fish";
}

export function exitStatusVar(): string {
	return isFishShell() ? "$status" : "$?";
}

export function shellEscape(s: string): string {
	return `'${s.replace(/'/g, "'\\''")}'`;
}

export function tailLines(text: string, lines: number): string {
	const split = text.split("\n");

	if (split.length <= lines) return text;

	return split.slice(-lines).join("\n");
}

export function zellijPaneId(surface: string): string {
	return surface.startsWith("pane:") ? surface.slice("pane:".length) : surface;
}

function zellijEnv(surface?: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };

	if (surface) env.ZELLIJ_PANE_ID = zellijPaneId(surface);

	return env;
}

const ZELLIJ_PANE_SCOPED_ACTIONS = new Set([
	"close-pane",
	"dump-screen",
	"move-pane",
	"rename-pane",
	"write",
	"write-chars",
]);

function zellijActionArgs(args: string[], surface?: string): string[] {
	if (!surface || args.includes("--pane-id")) return args;
	const [action] = args;

	if (!action || !ZELLIJ_PANE_SCOPED_ACTIONS.has(action)) return args;

	return [action, "--pane-id", zellijPaneId(surface), ...args.slice(1)];
}

export function zellijActionSync(args: string[], surface?: string): string {
	return execFileSync("zellij", ["action", ...zellijActionArgs(args, surface)], {
		encoding: "utf8",
		env: zellijEnv(surface),
	});
}
