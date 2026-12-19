import { mkdirSync } from "node:fs";
import subagentsExtension from "../../src/subagents.ts";
import { type BeforeAgentStartEvent, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, assert, createTestDir, describe, it, join, writeFileSync } from "../support/index.ts";
import { extensionContext, recordingUi } from "../support/extension-context.ts";
import { resetSubagentStateForTest } from "../support/project.ts";
import { SubagentsExtensionHost } from "../support/subagents-extension-host.ts";

const NOTICE =
	"Interactive subagents need the Herdr app (herdr-core + herdr-app); the Herdr TUI is not supported. Start Pi in a Herdr app pane to use default-worker, pane-worker. Get Herdr: https://herdr.dev";

function writeAgents(dir: string) {
	const configDir = join(dir, "agent-root");
	const agentsDir = join(configDir, "agents");
	mkdirSync(agentsDir, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = configDir;
	writeFileSync(
		join(agentsDir, "pane-worker.md"),
		`---\nname: pane-worker\ndescription: Pane\nmode: interactive\n---\n\nBody.`,
	);
	writeFileSync(join(agentsDir, "default-worker.md"), `---\nname: default-worker\ndescription: Default\n---\n\nBody.`);
	writeFileSync(
		join(agentsDir, "job-worker.md"),
		`---\nname: job-worker\ndescription: Job\nmode: background\n---\n\nBody.`,
	);
}

function beforeAgentStart(dir: string) {
	const event: BeforeAgentStartEvent = {
		type: "before_agent_start",
		messageType: "user",
		prompt: "",
		systemPrompt: "",
		systemPromptOptions: {
			cwd: dir,
			selectedTools: [],
			hiddenTools: [],
			toolSnippets: {},
			toolGuidelines: {},
			promptGuidelines: [],
			appendSystemPrompt: "",
			sections: {},
			contextFiles: [],
			skills: [],
		},
	};

	return event;
}

async function buildRosters(dir: string, sessionManager: SessionManager, hasUI: boolean, runs: number) {
	const host = new SubagentsExtensionHost();
	subagentsExtension(host.api);
	const ui = recordingUi();
	const sections: Array<string | null | undefined> = [];

	for (let run = 0; run < runs; run++) {
		const event = beforeAgentStart(dir);
		// oxlint-disable-next-line no-await-in-loop -- the roster builds of one session run one after another
		await host.emitAndCollect(event, extensionContext({ cwd: dir, hasUI, ui, sessionManager }));
		sections.push(event.systemPromptOptions.sections.subagents);
	}

	await host.shutdownSession(extensionContext({ cwd: dir, hasUI: false, sessionManager }));

	return { notices: ui.notifications, sections };
}

void describe("notice for interactive agents left out of the roster", () => {
	afterEach(() => resetSubagentStateForTest());

	void it("warns once per session with the hidden agent names, also after a reload of the extension", async () => {
		const dir = createTestDir();
		writeAgents(dir);
		const sessionManager = SessionManager.inMemory(dir);

		const first = await buildRosters(dir, sessionManager, true, 2);
		assert.deepEqual(first.notices, [{ message: NOTICE, type: "warning" }]);
		assert.match(first.sections[1] ?? "", /job-worker/);
		assert.doesNotMatch(first.sections[1] ?? "", /pane-worker|default-worker/);

		const reloaded = await buildRosters(dir, sessionManager, true, 1);
		assert.deepEqual(reloaded.notices, [], "a /reload keeps the session id and does not repeat the notice");

		const next = await buildRosters(dir, SessionManager.inMemory(dir), true, 1);
		assert.deepEqual(next.notices, [{ message: NOTICE, type: "warning" }], "a new session gets its own notice");
	});

	void it("does not fall back to an earlier roster outside the Herdr app when the agent files fail to load", async () => {
		const dir = createTestDir();
		writeAgents(dir);
		const sessionManager = SessionManager.inMemory(dir);
		const earlier = await buildRosters(dir, sessionManager, false, 1);
		assert.match(earlier.sections[0] ?? "", /pane-worker/);
		sessionManager.appendMessage({
			role: "system",
			content: "",
			sections: { subagents: earlier.sections[0] ?? null },
			timestamp: 0,
		});
		writeFileSync(
			join(dir, "agent-root", "agents", "pane-worker.md"),
			`---\nname: pane-worker\ndescription: Pane\ntimeout: broken\n---\n\nBody.`,
		);

		const { notices, sections } = await buildRosters(dir, sessionManager, true, 1);

		assert.equal(sections[0], undefined);
		assert.match(
			notices[0]?.message ?? "",
			/^Could not build the agent list for the system prompt, so the model gets no agent list: /,
		);
	});

	void it("shows no notice and hides nothing in a session without a UI", async () => {
		const dir = createTestDir();
		writeAgents(dir);

		const { notices, sections } = await buildRosters(dir, SessionManager.inMemory(dir), false, 1);

		assert.deepEqual(notices, []);
		assert.match(sections[0] ?? "", /pane-worker/);
		assert.match(sections[0] ?? "", /default-worker/);
	});
});
