import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isFishShell, requireMux, shellEscape } from "./core.ts";
import {
	closeHerdrCoreTerminal,
	readHerdrCoreScreen,
	readHerdrCoreScreenAsync,
	sendHerdrCoreCommand,
} from "./herdr-core.ts";

export function sendCommand(surface: string, command: string): void {
	requireMux();
	sendHerdrCoreCommand(surface, command);
}

function stageShellCommand(command: string): string {
	const shell = (process.env.SHELL ?? "/bin/sh").trim() || "/bin/sh";
	const ext = isFishShell() ? ".fish" : ".sh";
	const scriptPath = join(tmpdir(), `pi-subagent-shell-${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`);
	writeFileSync(scriptPath, `#!${shell}\n${command}\n`, "utf8");
	chmodSync(scriptPath, 0o700);

	return scriptPath;
}

function buildStagedShellCommand(scriptPath: string): string {
	return `${shellEscape(scriptPath)}; rm -f ${shellEscape(scriptPath)}`;
}

/** Send a shell command staged in a script, so a long command reaches the terminal as one short line. */
export function sendShellCommand(surface: string, command: string): void {
	const scriptPath = stageShellCommand(command);

	try {
		sendCommand(surface, buildStagedShellCommand(scriptPath));
	} catch (error) {
		try {
			rmSync(scriptPath, { force: true });
		} catch {}

		throw error;
	}
}

/**
 * Send the launch command to a surface this launch created. A failed send means nothing will ever run there, so the
 * surface is closed instead of staying open and empty; a close that fails too is added to the send error.
 */
export function sendShellCommandToNewSurface(surface: string, command: string): void {
	try {
		sendShellCommand(surface, command);
	} catch (sendError) {
		let closeFailure: string | undefined;

		try {
			closeSurface(surface);
		} catch (closeError) {
			closeFailure = closeError instanceof Error ? closeError.message : String(closeError);
		}

		if (closeFailure === undefined) throw sendError;
		const sendFailure = sendError instanceof Error ? sendError.message : String(sendError);

		throw new Error(`${sendFailure}; closing the new surface ${surface} also failed: ${closeFailure}`, {
			cause: sendError,
		});
	}
}

export function readScreen(surface: string, lines = 50): string {
	requireMux();

	return readHerdrCoreScreen(surface, lines);
}

export function readScreenAsync(surface: string, lines = 50): Promise<string> {
	requireMux();

	return readHerdrCoreScreenAsync(surface, lines);
}

/** closeSurface as a promise, so concurrent closes of one surface can share it. */
export async function closeSurfaceAsync(surface: string): Promise<void> {
	closeSurface(surface);
}

export function closeSurface(surface: string): void {
	requireMux();
	closeHerdrCoreTerminal(surface);
}
