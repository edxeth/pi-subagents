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

export function sendCommand(surface: string, command: string) {
	requireMux();
	sendHerdrCoreCommand(surface, command);
}

function stageShellCommand(command: string) {
	const shell = (process.env.SHELL ?? "/bin/sh").trim() || "/bin/sh";
	const ext = isFishShell() ? ".fish" : ".sh";
	const scriptPath = join(tmpdir(), `pi-subagent-shell-${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`);
	writeFileSync(scriptPath, `#!${shell}\n${command}\n`, "utf8");
	chmodSync(scriptPath, 0o700);

	return scriptPath;
}

function buildStagedShellCommand(scriptPath: string) {
	return `${shellEscape(scriptPath)}; rm -f ${shellEscape(scriptPath)}`;
}

export function sendShellCommand(surface: string, command: string) {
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

export function sendShellCommandToNewSurface(surface: string, command: string) {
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

export function readScreen(surface: string, lines = 50) {
	requireMux();

	return readHerdrCoreScreen(surface, lines);
}

export function readScreenAsync(surface: string, lines = 50) {
	requireMux();

	return readHerdrCoreScreenAsync(surface, lines);
}

export async function closeSurfaceAsync(surface: string) {
	closeSurface(surface);
}

export function closeSurface(surface: string) {
	requireMux();
	closeHerdrCoreTerminal(surface);
}
