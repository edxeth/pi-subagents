import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isMuxAvailable } from "./core.ts";
import { findOnPath } from "./runtime-probe.ts";

// WARNING: a herdr-core server started in a Herdr TUI pane leaks HERDR_PANE_ID into every terminal; trust it only with TERM_PROGRAM=herdr.
function herdrTuiPresent() {
	return process.env.TERM_PROGRAM === "herdr" && !!process.env.HERDR_PANE_ID?.trim();
}

function herdrAppHome() {
	return process.env.HERDR_APP_HOME?.trim() || join(homedir(), ".config", "herdr-app");
}

function isFolder(path: string) {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

function herdrAppInstalled() {
	return isFolder(herdrAppHome()) || findOnPath("herdr-app") !== undefined;
}

export function isHerdrAppSetup() {
	return !herdrTuiPresent() && herdrAppInstalled() && isMuxAvailable();
}

export function herdrAppRequiredMessage(agentNames: readonly string[]) {
	return (
		"Interactive subagents need the Herdr app (herdr-core + herdr-app); the Herdr TUI is not supported. " +
		`Start Pi in a Herdr app pane to use ${agentNames.join(", ")}. Get Herdr: https://herdr.dev`
	);
}
