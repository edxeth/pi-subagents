import { mkdirSync } from "node:fs";
import { getAgentListEntries } from "../agent-list.ts";
import {
	assert,
	createTestDir,
	describe,
	it,
	join,
	writeExecutable,
	writeFileSync,
} from "../../../test/support/index.ts";

function writeAgents() {
	const configDir = join(createTestDir(), "agent-root");
	const agentsDir = join(configDir, "agents");
	mkdirSync(agentsDir, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = configDir;

	const agents = {
		"pane-worker": "mode: interactive",
		"default-worker": "",
		"job-worker": "mode: background",
		verifier: "llm-as-a-verifier: true",
	} satisfies Record<string, string>;

	for (const [name, field] of Object.entries(agents)) {
		writeFileSync(
			join(agentsDir, `${name}.md`),
			`---\nname: ${name}\ndescription: ${name} agent\n${field}\n---\n\nBody.`,
		);
	}

	return configDir;
}

function useHerdrAppPane() {
	const bin = createTestDir();
	writeExecutable(bin, "herdr-core", "#!/bin/sh\nexit 0\n");
	process.env.PATH = `${bin}:/usr/bin:/bin`;
	process.env.HC_TERMINAL_ID = "t1";
	process.env.HERDR_APP_HOME = bin;
}

function roster(callerHasUI: boolean) {
	const list = getAgentListEntries(createTestDir(), null, () => "lineage-only", {
		callerAgent: null,
		callerSpawnable: true,
		callerHasUI,
	});

	return { offered: list.entries.map((entry) => entry.name), hidden: list.hiddenInteractive };
}

void describe("roster outside the Herdr app setup", () => {
	void it("leaves interactive agents, with or without a mode line, out of a UI session's roster", () => {
		writeAgents();
		process.env.PATH = "/usr/bin:/bin";

		assert.deepEqual(roster(true), {
			offered: ["job-worker", "verifier"],
			hidden: ["default-worker", "pane-worker"],
		});
	});

	void it("offers every agent in a Herdr app pane", () => {
		writeAgents();
		useHerdrAppPane();

		assert.deepEqual(roster(true), {
			offered: ["default-worker", "job-worker", "pane-worker", "verifier"],
			hidden: [],
		});
	});

	void it("leaves a session without a UI unchanged: every agent is offered and launches in the background", () => {
		writeAgents();
		process.env.PATH = "/usr/bin:/bin";

		const list = getAgentListEntries(createTestDir(), null, () => "lineage-only", {
			callerAgent: null,
			callerSpawnable: true,
			callerHasUI: false,
		});

		assert.deepEqual(
			list.entries.map((entry) => [entry.name, entry.backgroundLaunch]),
			[
				["default-worker", true],
				["job-worker", true],
				["pane-worker", true],
				["verifier", true],
			],
		);
		assert.deepEqual(list.hiddenInteractive, []);
	});
});
