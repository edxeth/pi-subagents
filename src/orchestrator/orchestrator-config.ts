import { readJsonBoolean } from "../session/session-json.ts";
import { readSubagentsSettings, writeSubagentsSettings } from "../settings/subagents-settings-file.ts";

export const ORCHESTRATOR_MODE_VARIABLE = "PI_ORCHESTRATOR_MODE";

const ORCHESTRATOR_DEFAULT_KEY = "orchestratorDefault";

interface SavedDefault {
	saved: boolean;
	fileError?: string;
}

export interface OrchestratorDefaults extends SavedDefault {
	effective: boolean;
	source: "file" | "env" | "invalid-env";
	environmentError?: string;
}

function savedDefaultIn(read: ReturnType<typeof readSubagentsSettings>) {
	if (!read.ok) return { saved: false, fileError: read.error } satisfies SavedDefault;
	const value = read.data[ORCHESTRATOR_DEFAULT_KEY];

	if (value === undefined) return { saved: false } satisfies SavedDefault;
	const saved = readJsonBoolean(value);

	if (saved === undefined) {
		const fileError = `Could not read ${read.path}: ${ORCHESTRATOR_DEFAULT_KEY} must be a boolean`;

		return { saved: false, fileError } satisfies SavedDefault;
	}

	return { saved } satisfies SavedDefault;
}

export function loadOrchestratorDefaults(agentDir: string, environment: Readonly<Record<string, string | undefined>>) {
	const file: SavedDefault = savedDefaultIn(readSubagentsSettings(agentDir));
	const override = environment[ORCHESTRATOR_MODE_VARIABLE];

	if (override === undefined) return { ...file, effective: file.saved, source: "file" } satisfies OrchestratorDefaults;

	if (override === "1" || override === "0") {
		return { ...file, effective: override === "1", source: "env" } satisfies OrchestratorDefaults;
	}

	return {
		...file,
		effective: false,
		source: "invalid-env",
		environmentError: `${ORCHESTRATOR_MODE_VARIABLE} must be "1" or "0" (got ${JSON.stringify(override)}).`,
	} satisfies OrchestratorDefaults;
}

export function saveOrchestratorDefault(enabled: boolean, agentDir: string) {
	const read = readSubagentsSettings(agentDir);

	if (!read.ok) return read;
	const { fileError }: SavedDefault = savedDefaultIn(read);

	if (fileError !== undefined) return { ok: false as const, path: read.path, error: fileError };

	return writeSubagentsSettings(read, { ...read.data, [ORCHESTRATOR_DEFAULT_KEY]: enabled });
}
