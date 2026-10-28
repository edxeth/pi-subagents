import type { ExtensionAPI, SourceInfo, ToolInfo } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	assert,
	describe,
	filterToolNames,
	getDeniedToolNames,
	getSubagentToolAllowlistForTest,
	getSubagentToolDeniedNamesForTest,
	getSubagentToolLaunchArgsForTest,
	getSubagentToolsWarningForTest,
	getExtensionLaunchArgsForTest,
	getSubagentsExtensionPathForTest,
	installDeniedToolGuards,
	it,
	isPreparedChildSpawningAllowedForTest,
	withToolWarningForTest,
} from "../support/index.ts";
import { getSubagentToolsError } from "../../src/tools/policy.ts";

const FIXTURE_SOURCE_INFO: SourceInfo = { path: "test", source: "test", scope: "temporary", origin: "top-level" };

/** A complete ToolInfo entry for a tool known by name only. */
function toolInfo(name: string): ToolInfo {
	return {
		name,
		description: name,
		parameters: Type.Object({}),
		promptGuidelines: undefined,
		exposure: "direct",
		sourceInfo: FIXTURE_SOURCE_INFO,
	};
}

function withSetTabTitleEnv<T>(value: string | undefined, run: () => T): T {
	const original = process.env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE;

	try {
		if (value === undefined) delete process.env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE;
		else process.env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE = value;

		return run();
	} finally {
		if (original == null) delete process.env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE;
		else process.env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE = original;
	}
}

void describe("tool policy", () => {
	void describe("deny-tools enforcement", () => {
		void it("adds subagent_done to denied tools for auto-exit agents", () => {
			assert.deepEqual(getDeniedToolNames(true, "ask_user_question"), ["ask_user_question", "subagent_done"]);
		});

		void it("filters denied tool names and de-duplicates survivors", () => {
			assert.deepEqual(filterToolNames(["read", "ask_user_question", "read", "bash"], ["ask_user_question"]), [
				"read",
				"bash",
			]);
		});

		void it("keeps required subagent protocol tools available when built-in tools are narrowed", () => {
			withSetTabTitleEnv(undefined, () => {
				assert.deepEqual(getSubagentToolAllowlistForTest("bash"), [
					"bash",
					"subagent_done",
					"subagent_message",
					"subagent_wait_answer",
				]);
			});
		});

		void it("adds set_tab_title to narrowed child launch allowlists only when opted in", () => {
			withSetTabTitleEnv("1", () => {
				assert.deepEqual(getSubagentToolAllowlistForTest("bash"), [
					"bash",
					"subagent_done",
					"subagent_message",
					"subagent_wait_answer",
					"set_tab_title",
				]);
			});
		});

		void it("does not let disabled set_tab_title-only allowlists fall back to default tools", () => {
			withSetTabTitleEnv(undefined, () => {
				assert.deepEqual(getSubagentToolLaunchArgsForTest("set_tab_title", []), [
					"--tools",
					"subagent_done,subagent_message,subagent_wait_answer",
				]);
				// A removed tool name in deny-tools (caller_ping, removed in 3.0.0) only passes through; it has no effect.
				assert.deepEqual(getSubagentToolLaunchArgsForTest("set_tab_title", ["caller_ping", "subagent_done"]), [
					"--tools",
					"subagent_message,subagent_wait_answer",
					"--exclude-tools",
					"caller_ping,subagent_done",
				]);
			});
		});

		void it("removes denied subagent protocol tools from the launch allowlist", () => {
			withSetTabTitleEnv(undefined, () => {
				assert.deepEqual(getSubagentToolAllowlistForTest("bash,read", ["subagent_done"]), [
					"bash",
					"read",
					"subagent_message",
					"subagent_wait_answer",
				]);
			});
		});

		void it("keeps spawning tools available to a narrowed tools list when the agent has a spawn grant", () => {
			withSetTabTitleEnv(undefined, () => {
				assert.deepEqual(getSubagentToolAllowlistForTest("exec_command", [], true), [
					"exec_command",
					"subagent_done",
					"subagent_message",
					"subagent_wait_answer",
					"subagent",
					"subagent_resume",
					"subagent_kill",
					"subagent_status",
					"background_command",
				]);
			});
		});

		void it("lets deny-tools remove subagent_message from a spawning child's narrowed allowlist", () => {
			withSetTabTitleEnv(undefined, () => {
				assert.equal(
					getSubagentToolAllowlistForTest("exec_command", ["subagent_message"], true).includes("subagent_message"),
					false,
				);
			});
		});

		void it("keeps spawning tools out of a narrowed tools list without a spawn grant", () => {
			withSetTabTitleEnv(undefined, () => {
				assert.deepEqual(getSubagentToolAllowlistForTest("exec_command", ["subagent", "subagent_resume"], false), [
					"exec_command",
					"subagent_done",
					"subagent_message",
					"subagent_wait_answer",
				]);
			});
		});

		void it("lets deny-tools remove a granted spawning tool from the narrowed allowlist", () => {
			withSetTabTitleEnv(undefined, () => {
				assert.deepEqual(getSubagentToolAllowlistForTest("exec_command", ["subagent_resume"], true), [
					"exec_command",
					"subagent_done",
					"subagent_message",
					"subagent_wait_answer",
					"subagent",
					"subagent_kill",
					"subagent_status",
					"background_command",
				]);
			});
		});

		void it("passes granted spawning tools into narrowed --tools launch args", () => {
			withSetTabTitleEnv(undefined, () => {
				assert.deepEqual(getSubagentToolLaunchArgsForTest("exec_command", [], true), [
					"--tools",
					"exec_command,subagent_done,subagent_message,subagent_wait_answer,subagent,subagent_resume,subagent_kill,subagent_status,background_command",
				]);
			});
		});

		void it("keeps background_command with the spawning tools, so a spawning child can keep its tool calls short for its children (ADR 0007)", () => {
			withSetTabTitleEnv(undefined, () => {
				assert.equal(getSubagentToolAllowlistForTest("exec_command", [], true).includes("background_command"), true);
				assert.equal(getSubagentToolAllowlistForTest("exec_command", [], false).includes("background_command"), false);
				assert.equal(
					getSubagentToolAllowlistForTest("exec_command", ["background_command"], true).includes("background_command"),
					false,
				);
			});
		});

		void it("keeps subagent_status with the spawning tools so a spawning child can observe its own runs", () => {
			withSetTabTitleEnv(undefined, () => {
				assert.equal(getSubagentToolAllowlistForTest("exec_command", [], true).includes("subagent_status"), true);
				assert.equal(getSubagentToolAllowlistForTest("exec_command", [], false).includes("subagent_status"), false);
				assert.equal(
					getSubagentToolAllowlistForTest("exec_command", ["subagent_status"], true).includes("subagent_status"),
					false,
				);
			});
		});

		void it("keeps subagent_kill available so a spawning child can stop its own runs", () => {
			withSetTabTitleEnv(undefined, () => {
				assert.equal(getSubagentToolAllowlistForTest("exec_command", [], true).includes("subagent_kill"), true);
				assert.equal(getSubagentToolAllowlistForTest("exec_command", [], false).includes("subagent_kill"), false);
				assert.equal(
					getSubagentToolAllowlistForTest("exec_command", ["subagent_kill"], true).includes("subagent_kill"),
					false,
				);
			});
		});

		void it("keeps non-requested built-ins out of narrowed child launch allowlists", () => {
			assert.deepEqual(getSubagentToolAllowlistForTest("bash").includes("edit"), false);
			assert.deepEqual(getSubagentToolAllowlistForTest("bash").includes("write"), false);
			assert.deepEqual(getSubagentToolAllowlistForTest(undefined), []);
		});

		void it("treats a tools value without any tool name as an empty allowlist, not as modifiers", () => {
			withSetTabTitleEnv(undefined, () => {
				assert.deepEqual(getSubagentToolLaunchArgsForTest(" , ", []), [
					"--tools",
					"subagent_done,subagent_message,subagent_wait_answer",
				]);
			});
		});

		void it("maps omitted and all tools to default launch behavior", () => {
			assert.deepEqual(getSubagentToolLaunchArgsForTest(undefined), []);
			assert.deepEqual(getSubagentToolLaunchArgsForTest("all"), []);
			assert.deepEqual(getSubagentToolLaunchArgsForTest(" all "), []);
			assert.deepEqual(getSubagentToolLaunchArgsForTest("all", ["bash"]), ["--exclude-tools", "bash"]);
		});

		void it("maps tools none to no built-in tools while preserving extension tools", () => {
			assert.deepEqual(getSubagentToolAllowlistForTest("none"), []);
			assert.deepEqual(getSubagentToolLaunchArgsForTest("none"), ["--no-builtin-tools"]);
			assert.deepEqual(getSubagentToolLaunchArgsForTest("none", ["read", "subagent"]), [
				"--no-builtin-tools",
				"--exclude-tools",
				"read,subagent",
			]);
			assert.deepEqual(getSubagentToolDeniedNamesForTest("none"), [
				"read",
				"bash",
				"powershell",
				"edit",
				"write",
				"grep",
				"find",
				"ls",
			]);
		});

		void it("maps narrowed built-in tools to a tool allowlist with protocol tools", () => {
			withSetTabTitleEnv(undefined, () => {
				assert.deepEqual(getSubagentToolLaunchArgsForTest("bash", []), [
					"--tools",
					"bash,subagent_done,subagent_message,subagent_wait_answer",
				]);
			});
		});

		void it("passes extension and custom tool names through narrowed child launch allowlists", () => {
			withSetTabTitleEnv(undefined, () => {
				assert.deepEqual(getSubagentToolLaunchArgsForTest("bash,mcp", []), [
					"--tools",
					"bash,mcp,subagent_done,subagent_message,subagent_wait_answer",
				]);
			});
		});

		void it("keeps a denied custom tool in --exclude-tools even when it appears in the allowlist", () => {
			withSetTabTitleEnv(undefined, () => {
				assert.deepEqual(getSubagentToolLaunchArgsForTest("bash,mcp", ["mcp"]), [
					"--tools",
					"bash,mcp,subagent_done,subagent_message,subagent_wait_answer",
					"--exclude-tools",
					"mcp",
				]);
			});
		});

		void it("passes +name/-name lists to Pi as written, without appending protocol tools", () => {
			// Pi applies these entries to the child's default selection and keeps
			// extension tools such as subagent_message registered and active, while it
			// rejects a list that mixes them with plain names (docs/cli.md#tools).
			withSetTabTitleEnv(undefined, () => {
				assert.deepEqual(getSubagentToolLaunchArgsForTest("+codemode, -write"), ["--tools", "+codemode,-write"]);
				assert.deepEqual(getSubagentToolLaunchArgsForTest("+codemode", ["subagent"]), [
					"--tools",
					"+codemode",
					"--exclude-tools",
					"subagent",
				]);
			});
		});

		void it("AC4/AC7: leaves tool arguments for codemode and MCP lists as written and never adds --no-mcp", () => {
			// A narrowed list does not stop MCP servers: a custom tool can call MCP tools
			// without codemode, so only an explicit `flags: --no-mcp` may turn MCP off.
			withSetTabTitleEnv(undefined, () => {
				assert.deepEqual(getSubagentToolLaunchArgsForTest("read,codemode", []), [
					"--tools",
					"read,codemode,subagent_done,subagent_message,subagent_wait_answer",
				]);

				assert.deepEqual(getSubagentToolLaunchArgsForTest("read,codemode,mcp__*", []), [
					"--tools",
					"read,codemode,mcp__*,subagent_done,subagent_message,subagent_wait_answer",
				]);

				assert.deepEqual(getSubagentToolLaunchArgsForTest("read,bridge", []), [
					"--tools",
					"read,bridge,subagent_done,subagent_message,subagent_wait_answer",
				]);

				assert.deepEqual(getSubagentToolLaunchArgsForTest("read", []), [
					"--tools",
					"read,subagent_done,subagent_message,subagent_wait_answer",
				]);
				assert.deepEqual(getSubagentToolLaunchArgsForTest("all", []), []);
				assert.deepEqual(getSubagentToolLaunchArgsForTest(undefined, []), []);
				assert.deepEqual(getSubagentToolLaunchArgsForTest("none", []), ["--no-builtin-tools"]);
			});
		});

		void it("rejects tools lists that Pi's --tools refuses", () => {
			assert.match(getSubagentToolsError("read, +codemode") ?? "", /mixes tool names with \+name\/-name entries/);
			assert.match(getSubagentToolsError("+mcp__pen__*") ?? "", /is a pattern/);

			for (const valid of [undefined, "all", "none", "read, bash", "+codemode, -write", "read, mcp__pen__*"]) {
				assert.equal(getSubagentToolsError(valid), null, `${valid} is a valid tools value`);
			}
		});

		void it("does not report tool patterns or +/- entries of known tools as typos", () => {
			assert.equal(getSubagentToolsWarningForTest("read*,ls*"), null);
			assert.equal(getSubagentToolsWarningForTest("-bash,+codemode"), null);
			assert.equal(getSubagentToolsWarningForTest("+edti")?.suggestion, "edit");
		});

		void it("warns (non-blocking) on a likely built-in typo instead of letting Pi silently drop it", () => {
			const transposition = getSubagentToolsWarningForTest("read,edti");
			assert.equal(transposition?.suggestion, "edit");
			assert.equal(transposition?.name, "edti");
			assert.match(transposition?.message ?? "", /may be a typo of built-in "edit"/);
			assert.match(transposition?.message ?? "", /Warning:/);

			assert.equal(getSubagentToolsWarningForTest("rerd")?.suggestion, "read");
			assert.equal(getSubagentToolsWarningForTest("wr1te")?.suggestion, "write");
		});

		void it("does not flag legitimate custom/extension tool names as built-in typos", () => {
			assert.equal(getSubagentToolsWarningForTest("read,mcp"), null);
			assert.equal(getSubagentToolsWarningForTest("reader"), null);
			assert.equal(getSubagentToolsWarningForTest("subagent_message"), null);
			assert.equal(getSubagentToolsWarningForTest("all"), null);
			assert.equal(getSubagentToolsWarningForTest("none"), null);
			assert.equal(getSubagentToolsWarningForTest(undefined), null);
		});

		void it("reports a warning for plausible near-builtin custom names instead of blocking them", () => {
			// exit≈edit, hash≈bash, reads≈read: these are plausible custom tools,
			// so the guard must only WARN (never block). It still surfaces the hint.
			assert.equal(getSubagentToolsWarningForTest("exit")?.suggestion, "edit");
			assert.equal(getSubagentToolsWarningForTest("hash")?.suggestion, "bash");
			assert.equal(getSubagentToolsWarningForTest("reads")?.suggestion, "read");
		});

		void it("preserves terminate and details when prepending a warning to a result", () => {
			const result = withToolWarningForTest(
				{
					content: [{ type: "text", text: "Sub-agent started." }],
					details: { status: "started" },
					terminate: true,
				},
				"Warning: edti may be a typo of edit.",
			);

			assert.equal(result.terminate, true);
			assert.deepEqual(result.details, {
				status: "started",
			});

			const text = result.content
				.filter((block): block is Extract<typeof block, { type: "text" }> => block.type === "text")
				.map((block) => block.text)
				.join("\n");

			assert.match(text, /Warning: edti may be a typo of edit\./);
			assert.match(text, /Sub-agent started\./);

			// No warning: result returned untouched, including terminate.
			const untouched = withToolWarningForTest(
				{
					content: [{ type: "text", text: "ok" }],
					details: {},
					terminate: true,
				},
				"",
			);

			assert.equal(untouched.terminate, true);
		});

		void it("preserves CLI-disabled built-ins while applying denied tool filters", () => {
			const allTools = [toolInfo("read"), toolInfo("bash"), toolInfo("subagent_message")];
			let activeTools = ["subagent_message"];

			const pi: Pick<ExtensionAPI, "getAllTools" | "getActiveTools" | "setActiveTools" | "registerTool"> = {
				getAllTools: () => allTools,
				getActiveTools: () => activeTools,
				setActiveTools: (toolNames: string[]) => {
					activeTools = [...toolNames];
				},
				registerTool(definition: { name: string }) {
					allTools.push(toolInfo(definition.name));
					activeTools.push(definition.name);
				},
			};

			const { applyDeniedTools } = installDeniedToolGuards(pi, false);
			assert.deepEqual(applyDeniedTools(), ["subagent_message"]);
			assert.deepEqual(activeTools, ["subagent_message"]);
		});

		void it("keeps denied tools out of the active set after registration and later setActiveTools calls", () => {
			const allTools = [toolInfo("read"), toolInfo("bash"), toolInfo("ask_user_question")];
			let activeTools = allTools.map((tool) => tool.name);
			const changes: Array<{ active: string[]; denied: string[] }> = [];

			const pi: Pick<ExtensionAPI, "getAllTools" | "getActiveTools" | "setActiveTools" | "registerTool"> = {
				getAllTools: () => allTools,
				getActiveTools: () => activeTools,
				setActiveTools: (toolNames: string[]) => {
					activeTools = [...toolNames];
				},
				registerTool: (definition: { name: string }) => {
					allTools.push(toolInfo(definition.name));
				},
			};

			const original = process.env.PI_DENY_TOOLS;
			process.env.PI_DENY_TOOLS = "ask_user_question";

			try {
				const { applyDeniedTools } = installDeniedToolGuards(pi, false, (active, denied) => {
					changes.push({ active: [...active], denied: [...denied] });
				});

				assert.deepEqual(applyDeniedTools(), ["read", "bash"]);
				assert.deepEqual(activeTools, ["read", "bash"]);

				assert.deepEqual(activeTools, ["read", "bash"]);

				pi.setActiveTools(["read", "ask_user_question", "bash"]);
				assert.deepEqual(activeTools, ["read", "bash"]);
				assert.equal(changes.at(-1)?.denied.join(","), "ask_user_question");
			} finally {
				if (original == null) delete process.env.PI_DENY_TOOLS;
				else process.env.PI_DENY_TOOLS = original;
			}
		});
	});

	void describe("child spawn grant detection", () => {
		void it("treats a positive child budget as a spawn grant", () => {
			assert.equal(isPreparedChildSpawningAllowedForTest(1), true);
		});

		void it("treats a null budget or a missing spawn policy as no grant", () => {
			assert.equal(isPreparedChildSpawningAllowedForTest(null), false);
			assert.equal(isPreparedChildSpawningAllowedForTest(undefined), false);
		});
	});

	void describe("spawning tool availability behind an extensions allowlist", () => {
		void it("force-loads pi-subagents when an extensions list would drop it from a granted child", () => {
			assert.deepEqual(getExtensionLaunchArgsForTest(["npm:pi-fancy-footer"], "/tmp/subagent-done.ts", true), [
				"--no-extensions",
				"-e",
				"/tmp/subagent-done.ts",
				"-e",
				"npm:pi-fancy-footer",
				"-e",
				getSubagentsExtensionPathForTest(),
			]);
		});

		void it("leaves the extension list alone for a child without a spawn grant", () => {
			assert.deepEqual(getExtensionLaunchArgsForTest(["npm:pi-fancy-footer"], "/tmp/subagent-done.ts", false), [
				"--no-extensions",
				"-e",
				"/tmp/subagent-done.ts",
				"-e",
				"npm:pi-fancy-footer",
			]);
		});

		void it("does not force-load pi-subagents twice when the list already names it", () => {
			assert.deepEqual(getExtensionLaunchArgsForTest(["npm:pi-subagents"], "/tmp/subagent-done.ts", true), [
				"--no-extensions",
				"-e",
				"/tmp/subagent-done.ts",
				"-e",
				"npm:pi-subagents",
			]);
			assert.deepEqual(
				getExtensionLaunchArgsForTest(["/home/u/.pi/agent/extensions/pi-subagents/src/index.ts"], "/tmp/done.ts", true),
				["--no-extensions", "-e", "/tmp/done.ts", "-e", "/home/u/.pi/agent/extensions/pi-subagents/src/index.ts"],
			);
		});

		void it("keeps inherited extensions untouched when the agent sets no extensions list", () => {
			assert.deepEqual(getExtensionLaunchArgsForTest(undefined, "/tmp/subagent-done.ts", true), [
				"-e",
				"/tmp/subagent-done.ts",
			]);
		});
	});
});
