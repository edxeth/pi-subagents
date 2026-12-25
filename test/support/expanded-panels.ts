import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPanelCollapse, panelCollapse } from "../../src/panel/panel-collapse.ts";
import { createTestDir } from "./index.ts";

export const EXPANDED_PANELS_SETTINGS = { panels: { agents: "expanded", jobs: "expanded" } };

function expandedSettingsDir() {
	const dir = createTestDir();

	writeFileSync(join(dir, "pi-subagents.json"), JSON.stringify(EXPANDED_PANELS_SETTINGS));

	return dir;
}

// WARNING: both panels start collapsed by default; a test that draws a panel's rows uses a store loaded from a temp agent dir that saved both expanded. PI_CODING_AGENT_DIR stays on that dir until env.ts restores it after the test, so a toggle never writes the developer's file.
export function expandedPanels() {
	process.env.PI_CODING_AGENT_DIR = expandedSettingsDir();
	const collapse = createPanelCollapse();

	collapse.load("agents");
	collapse.load("jobs");

	return collapse;
}

// WARNING: the shared store reads Pi's agent dir when it loads; this loads it from a temp dir that saved both panels expanded and puts PI_CODING_AGENT_DIR back, so the developer's file is never read or written.
export function expandSharedPanels() {
	const before = process.env.PI_CODING_AGENT_DIR;

	process.env.PI_CODING_AGENT_DIR = expandedSettingsDir();

	try {
		panelCollapse.load("agents");
		panelCollapse.load("jobs");
	} finally {
		if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = before;
	}
}
