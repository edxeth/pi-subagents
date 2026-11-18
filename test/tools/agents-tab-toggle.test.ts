import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOverlay, renderText } from "./overlay-harness.ts";
import { afterEach, assert, describe, it } from "../support/index.ts";
import { resetSubagentStateForTest } from "../support/project.ts";

interface AgentDirFixture {
	dir: string;
	agentFile: string;
}

function makeAgentDir(name: string, frontmatter: string): AgentDirFixture {
	const dir = mkdtempSync(join(tmpdir(), `pi-subagents-${name}-`));
	const agentsDir = join(dir, "agents");
	mkdirSync(agentsDir, { recursive: true });
	const agentFile = join(agentsDir, `aaa-${name}.md`);
	writeFileSync(agentFile, `---\nname: aaa-${name}\n${frontmatter}description: ${name} test agent\n---\n\nBody.`);
	process.env.PI_CODING_AGENT_DIR = dir;

	return { dir, agentFile };
}

void describe("agents tab enabled toggle", () => {
	afterEach(() => {
		resetSubagentStateForTest();
	});

	void it("toggles the selected agent's enabled state in its file with Space", () => {
		const { agentFile } = makeAgentDir("togglable", "");
		const { overlay } = createOverlay();

		try {
			overlay.handleInput("\x1b[C"); // Running -> Completed
			overlay.handleInput("\x1b[C"); // Completed -> Agents

			const before = renderText(overlay);
			assert.ok(before.includes("aaa-togglable"), `Expected agent row in:\n${before}`);
			assert.ok(!before.includes("aaa-togglable on"), `Row must not show "on" status:\n${before}`);
			assert.ok(before.includes("Space disable"), `Expected disable hint in:\n${before}`);

			overlay.handleInput(" ");
			const after = renderText(overlay);
			assert.ok(!after.includes("aaa-togglable off"), `Row must not show "off" status:\n${after}`);
			assert.ok(after.includes("Space enable"), `Expected enable hint in:\n${after}`);
			assert.match(readFileSync(agentFile, "utf8"), /^enabled: false$/m);

			overlay.handleInput(" ");
			assert.match(readFileSync(agentFile, "utf8"), /^enabled: true$/m);
		} finally {
			overlay.dispose();
		}
	});

	void it("keeps a disabled agent visible so it can be re-enabled", () => {
		const { agentFile } = makeAgentDir("paused", "enabled: false\n");
		const { overlay } = createOverlay();

		try {
			overlay.handleInput("\x1b[C");
			overlay.handleInput("\x1b[C");
			const text = renderText(overlay);
			assert.ok(text.includes("aaa-paused"), `Expected disabled agent listed in:\n${text}`);
			assert.ok(!text.includes("aaa-paused off"), `Row must not show "off" status:\n${text}`);
			assert.ok(text.includes("Space enable"), `Expected enable hint in:\n${text}`);

			overlay.handleInput(" ");
			assert.match(readFileSync(agentFile, "utf8"), /^enabled: true$/m);
		} finally {
			overlay.dispose();
		}
	});
});
