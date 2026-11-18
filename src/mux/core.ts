import { basename } from "node:path";
import { defaultMuxRuntimeProbe } from "./runtime-probe.ts";

export function isMuxAvailable() {
	return !!process.env.HC_TERMINAL_ID?.trim() && defaultMuxRuntimeProbe.hasCommand("herdr-core");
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

export function tailLines(text: string, lines: number) {
	const split = text.split("\n");

	if (split.length <= lines) return text;

	return split.slice(-lines).join("\n");
}
