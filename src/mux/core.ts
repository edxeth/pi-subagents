import { basename } from "node:path";
import { findOnPath } from "./runtime-probe.ts";

type TerminalEnv = Readonly<Record<string, string | undefined>>;

export function callerTerminal(env: TerminalEnv = process.env) {
	return env.HC_TERMINAL_ID?.trim() || undefined;
}

export function isMuxAvailable() {
	return callerTerminal() !== undefined && findOnPath("herdr-core") !== undefined;
}

export function muxSetupHint() {
	return "Start pi in a herdr-core terminal (a Herdr app pane, or `hc run pi`).";
}

export function requireMux() {
	if (!isMuxAvailable()) throw new Error(`No herdr-core terminal found. ${muxSetupHint()}`);
}

export function isFishShell() {
	const shell = process.env.SHELL ?? "";

	return basename(shell) === "fish";
}

export function exitStatusVar() {
	return isFishShell() ? "$status" : "$?";
}

export function shellEscape(s: string) {
	return `'${s.replace(/'/g, "'\\''")}'`;
}
