import { afterEach, assert, createTestDir, describe, it, join, mkdirSync, writeFileSync } from "../support/index.ts";
import { extensionContext } from "../support/extension-context.ts";
import { subagentsExtension } from "../support/project.ts";
import { SubagentsExtensionHost } from "../support/subagents-extension-host.ts";
import { resetSubagentState } from "../support/running-subagents.ts";

function writeGlobalAgent(configDir: string, frontmatter: string) {
	const agentsDir = join(configDir, "agents");
	mkdirSync(agentsDir, { recursive: true });
	writeFileSync(join(agentsDir, "worker.md"), `---\n${frontmatter}\n---\n\nWorker body.`);
}

void describe("extension registration gating", () => {
	afterEach(() => resetSubagentState());

	void it("registers no tools, commands, shortcuts, renderers, or handlers when no agent definitions exist", () => {
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		mkdirSync(join(configDir, "agents"), { recursive: true });
		process.env.PI_CODING_AGENT_DIR = configDir;
		const prevCwd = process.cwd();
		process.chdir(dir);

		try {
			const host = new SubagentsExtensionHost();
			subagentsExtension(host.api);
			assert.deepEqual([...host.tools.keys()], []);
			assert.deepEqual([...host.commands.keys()], []);
			assert.deepEqual([...host.shortcuts.keys()], []);
			assert.deepEqual([...host.messageRenderers.keys()], []);
			assert.deepEqual([...host.handlers.keys()], []);
		} finally {
			process.chdir(prevCwd);
		}
	});

	void it("registers the full subagent surface when an agent definition exists", async () => {
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		writeGlobalAgent(configDir, "name: worker\ndescription: Worker for gating tests");
		process.env.PI_CODING_AGENT_DIR = configDir;
		const prevCwd = process.cwd();
		process.chdir(dir);

		try {
			const host = new SubagentsExtensionHost();
			subagentsExtension(host.api);
			assert.deepEqual([...host.tools.keys()].toSorted(), [
				"exec_command",
				"subagent",
				"subagent_kill",
				"subagent_message",
				"subagent_resume",
				"subagent_status",
			]);

			for (const [name, tool] of host.tools) {
				assert.equal(tool.exposure, name === "exec_command" ? undefined : "model-only", `${name} exposure`);
			}

			assert.deepEqual([...host.commands.keys()], ["swarm", "subagents", "jobs"]);
			assert.deepEqual([...host.shortcuts.keys()], ["alt+shift+s", "alt+shift+j", "alt+s", "ctrl+alt+b"]);
			assert.deepEqual([...host.messageRenderers.keys()].toSorted(), [
				"background_command_exit",
				"jobs_operator_message",
				"subagent_attention",
				"subagent_message",
				"subagent_ping",
				"subagent_result",
			]);
			assert.deepEqual([...host.handlers.keys()].toSorted(), [
				"agent_before_settle",
				"agent_end",
				"agent_settled",
				"agent_start",
				"before_agent_start",
				"cache_warming_decision",
				"context",
				"input",
				"message_end",
				"message_start",
				"model_select",
				"session_before_compact",
				"session_before_fork",
				"session_before_switch",
				"session_before_tree",
				"session_compact",
				"session_compact_failed",
				"session_shutdown",
				"session_start",
				"session_tree",
				"thinking_level_select",
				"tool_call",
				"tool_execution_end",
				"tool_execution_start",
				"tool_result",
				"turn_end",
				"turn_start",
				"user_bash",
			]);

			await host.shutdownSession(extensionContext());
		} finally {
			process.chdir(prevCwd);
		}
	});

	void it("leaves exec_command to the child helper in a child that cannot spawn, also on the opt-in, so the name is registered once", async () => {
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		writeGlobalAgent(configDir, "name: worker\ndescription: Worker for gating tests");
		process.env.PI_CODING_AGENT_DIR = configDir;
		const prevCwd = process.cwd();
		process.chdir(dir);

		const cases = [
			{ deny: "subagent,subagent_resume,subagent_kill", optIn: "", registered: false },
			{ deny: "subagent,subagent_resume,subagent_kill", optIn: "1", registered: false },
			{ deny: "", optIn: "1", registered: false },
			{ deny: "", optIn: "", registered: true },
			{ deny: "subagent,subagent_resume,subagent_kill,exec_command", optIn: "1", registered: false },
		];

		try {
			for (const { deny, optIn, registered } of cases) {
				process.env.PI_DENY_TOOLS = deny;
				process.env.PI_SUBAGENT_EXEC_COMMAND = optIn;
				const host = new SubagentsExtensionHost();
				subagentsExtension(host.api);
				assert.equal(host.tools.has("exec_command"), registered, `deny ${deny}, opt-in "${optIn}"`);
				assert.equal(host.tools.has("subagent"), deny === "");
				// oxlint-disable-next-line no-await-in-loop -- each host is closed before the next one registers
				await host.shutdownSession(extensionContext());
				resetSubagentState();
			}
		} finally {
			delete process.env.PI_DENY_TOOLS;
			delete process.env.PI_SUBAGENT_EXEC_COMMAND;
			process.chdir(prevCwd);
		}
	});

	void it("registers without validating the partial pre-trust catalog when a global message rule names a project-only agent", async () => {
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		writeGlobalAgent(configDir, "name: worker\ndescription: Worker\nmessage-to: siblings:project-worker");
		mkdirSync(join(dir, ".pi", "agents"), { recursive: true });
		writeFileSync(join(dir, ".pi", "agents", "project-worker.md"), "---\nname: project-worker\ndescription: P\n---\n");
		process.env.PI_CODING_AGENT_DIR = configDir;
		const prevCwd = process.cwd();
		process.chdir(dir);

		try {
			const host = new SubagentsExtensionHost();
			subagentsExtension(host.api);
			assert.ok(host.tools.has("subagent"));
			await host.shutdownSession(extensionContext());
		} finally {
			process.chdir(prevCwd);
		}
	});

	void it("registers on a project agent file name alone, without reading the untrusted file", async () => {
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		mkdirSync(join(configDir, "agents"), { recursive: true });
		mkdirSync(join(dir, ".pi", "agents", "unreadable.md"), { recursive: true });
		process.env.PI_CODING_AGENT_DIR = configDir;
		const prevCwd = process.cwd();
		process.chdir(dir);

		try {
			const host = new SubagentsExtensionHost();
			subagentsExtension(host.api);
			assert.ok(host.tools.has("subagent"));
			await host.shutdownSession(extensionContext());
		} finally {
			process.chdir(prevCwd);
		}
	});

	void it("registers nothing when the only agent definition is disabled", () => {
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		writeGlobalAgent(configDir, "name: worker\ndescription: Disabled worker\nenabled: false");
		process.env.PI_CODING_AGENT_DIR = configDir;
		const prevCwd = process.cwd();
		process.chdir(dir);

		try {
			const host = new SubagentsExtensionHost();
			subagentsExtension(host.api);
			assert.deepEqual([...host.tools.keys()], []);
			assert.deepEqual([...host.commands.keys()], []);
			assert.deepEqual([...host.shortcuts.keys()], []);
			assert.deepEqual([...host.messageRenderers.keys()], []);
			assert.deepEqual([...host.handlers.keys()], []);
		} finally {
			process.chdir(prevCwd);
		}
	});
});
