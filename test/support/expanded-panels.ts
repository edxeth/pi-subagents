import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPanelCollapse } from "../../src/panel/panel-collapse.ts";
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
