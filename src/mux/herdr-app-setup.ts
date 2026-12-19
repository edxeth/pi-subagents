import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { isMuxAvailable } from "./core.ts";

type SetupEnv = Readonly<Record<string, string | undefined>>;

function isSet(value: string | undefined) {
	return !!value?.trim();
}

// WARNING: a herdr-core server started in a Herdr TUI pane leaks HERDR_PANE_ID into every terminal; trust it only with TERM_PROGRAM=herdr.
function herdrTuiPresent(env: SetupEnv) {
	return env.TERM_PROGRAM === "herdr" && isSet(env.HERDR_PANE_ID);
}

function herdrAppHome(env: SetupEnv) {
	const override = env.HERDR_APP_HOME?.trim();

	return override ? override : join(homedir(), ".config", "herdr-app");
}

function isFolder(path: string) {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

function isExecutableFile(path: string) {
	try {
		if (!statSync(path).isFile()) return false;
		accessSync(path, constants.X_OK);

		return true;
	} catch {
		return false;
	}
}

// WARNING: scan PATH here, never `command -v`: the check runs on every roster build and must start no process.
function herdrAppOnPath(env: SetupEnv) {
	if (env.PATH === undefined) return false;

	return env.PATH.split(delimiter).some((folder) => isExecutableFile(join(folder || ".", "herdr-app")));
}

function herdrAppInstalled(env: SetupEnv) {
	return isFolder(herdrAppHome(env)) || herdrAppOnPath(env);
}

export function isHerdrAppSetup() {
	const env = process.env;

	return !herdrTuiPresent(env) && herdrAppInstalled(env) && isMuxAvailable();
}

export function herdrAppRequiredMessage(agentNames: readonly string[]) {
	return (
		"Interactive subagents need the Herdr app (herdr-core + herdr-app); the Herdr TUI is not supported. " +
		`Start Pi in a Herdr app pane to use ${agentNames.join(", ")}. Get Herdr: https://herdr.dev`
	);
}
