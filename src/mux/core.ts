import { basename } from "node:path";
import { defaultMuxRuntimeProbe } from "./runtime-probe.ts";

/**
 * Whether Pi runs in a herdr-core terminal: herdr-core sets HC_TERMINAL_ID there, and the `herdr-core` binary is on
 * PATH. Pi never calls `hc`: some window managers ship another `hc`.
 */
export function isMuxAvailable(): boolean {
	return !!process.env.HC_TERMINAL_ID?.trim() && defaultMuxRuntimeProbe.hasCommand("herdr-core");
}

export function muxSetupHint(): string {
	return "Start pi in a herdr-core terminal (a Herdr app pane, or `hc run pi`).";
}

/** Throw the setup hint unless Pi runs in a herdr-core terminal. */
export function requireMux(): void {
	if (!isMuxAvailable()) throw new Error(`No herdr-core terminal found. ${muxSetupHint()}`);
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
