import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPanelCollapse, panelCollapse } from "../../src/runtime/panel-collapse.ts";
import { createTestDir } from "./index.ts";

export const EXPANDED_PANELS_SETTINGS = { panels: { agents: "expanded", jobs: "expanded" } };

const quiet = { notify: () => {} };

function expandedSettingsDir() {
	const dir = createTestDir();

	writeFileSync(join(dir, "pi-subagents.json"), JSON.stringify(EXPANDED_PANELS_SETTINGS));

	return dir;
}

// WARNING: both panels start collapsed by default; a test that draws a panel's rows uses a store over a temp agent dir that saved both expanded.
export function expandedPanels() {
	const dir = expandedSettingsDir();
	const collapse = createPanelCollapse(() => dir);

	collapse.load("agents", quiet);
	collapse.load("jobs", quiet);

	return collapse;
}

// WARNING: the shared store reads Pi's agent dir when it loads; this loads it from a temp dir that saved both panels expanded and puts PI_CODING_AGENT_DIR back, so the developer's file is never read or written.
export function expandSharedPanels() {
	const before = process.env.PI_CODING_AGENT_DIR;

	process.env.PI_CODING_AGENT_DIR = expandedSettingsDir();

	try {
		panelCollapse.load("agents", quiet);
		panelCollapse.load("jobs", quiet);
	} finally {
		if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = before;
	}
}
