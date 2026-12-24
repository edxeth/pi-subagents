import * as fc from "fast-check";
import { assert, describe, it } from "../../../test/support/index.ts";
import {
	filterToolNames,
	getDeniedToolNames,
	getSubagentToolAllowlistForTest,
	getSubagentToolDeniedNamesForTest,
	getSubagentToolLaunchArgsForTest,
	getSubagentToolsWarningForTest,
	getExtensionLaunchArgsForTest,
	getSubagentsExtensionPathForTest,
	isPreparedChildSpawningAllowedForTest,
	withToolWarningForTest,
} from "../../../test/support/project.ts";
import { execCommandOptedIn, getSubagentToolsError } from "../policy.ts";

void describe("tool policy", () => {
	void describe("deny-tools enforcement", () => {
		void it("adds subagent_done to denied tools for auto-exit agents", () => {
			assert.deepEqual(getDeniedToolNames(true, ["ask_user_question"]), ["ask_user_question", "subagent_done"]);
		});

		void it("filters denied tool names and de-duplicates survivors", () => {
			assert.deepEqual(filterToolNames(["read", "ask_user_question", "read", "bash"], ["ask_user_question"]), [
				"read",
				"bash",
			]);
		});

		void it("keeps required subagent protocol tools available when built-in tools are narrowed", () => {
			assert.deepEqual(getSubagentToolAllowlistForTest("bash"), [
				"bash",
				"subagent_done",
				"subagent_message",
				"subagent_wait_answer",
			]);
		});

		void it("does not let an allowlist of only unknown names fall back to default tools", () => {
			assert.deepEqual(getSubagentToolLaunchArgsForTest("removed_tool", []), [
				"--tools",
				"removed_tool,subagent_done,subagent_message,subagent_wait_answer",
			]);
			assert.deepEqual(getSubagentToolLaunchArgsForTest("removed_tool", ["caller_ping", "subagent_done"]), [
				"--tools",
				"removed_tool,subagent_message,subagent_wait_answer",
				"--exclude-tools",
				"caller_ping,subagent_done",
			]);
		});

		void it("removes denied subagent protocol tools from the launch allowlist", () => {
			assert.deepEqual(getSubagentToolAllowlistForTest("bash,read", ["subagent_done"]), [
				"bash",
				"read",
				"subagent_message",
				"subagent_wait_answer",
			]);
		});

		void it("keeps spawning tools available to a narrowed tools list when the agent has a spawn grant", () => {
			assert.deepEqual(getSubagentToolAllowlistForTest("exec", [], true), [
				"exec",
				"subagent_done",
				"subagent_message",
				"subagent_wait_answer",
				"subagent",
				"subagent_resume",
				"subagent_kill",
				"subagent_status",
				"exec_command",
			]);
		});

		void it("lets deny-tools remove subagent_message from a spawning child's narrowed allowlist", () => {
			assert.equal(
				getSubagentToolAllowlistForTest("exec", ["subagent_message"], true).includes("subagent_message"),
				false,
			);
		});

		void it("keeps spawning tools out of a narrowed tools list without a spawn grant", () => {
			assert.deepEqual(getSubagentToolAllowlistForTest("exec", ["subagent", "subagent_resume"], false), [
				"exec",
				"subagent_done",
				"subagent_message",
				"subagent_wait_answer",
			]);
		});

		void it("lets deny-tools remove a granted spawning tool from the narrowed allowlist", () => {
			assert.deepEqual(getSubagentToolAllowlistForTest("exec", ["subagent_resume"], true), [
				"exec",
				"subagent_done",
				"subagent_message",
				"subagent_wait_answer",
				"subagent",
				"subagent_kill",
				"subagent_status",
				"exec_command",
			]);
		});

		void it("passes granted spawning tools into narrowed --tools launch args", () => {
			assert.deepEqual(getSubagentToolLaunchArgsForTest("exec", [], true), [
				"--tools",
				"exec,subagent_done,subagent_message,subagent_wait_answer,subagent,subagent_resume,subagent_kill,subagent_status,exec_command",
			]);
		});

		void it("keeps exec_command with the spawning tools, so a spawning child can keep its tool calls short for its children (ADR 0007)", () => {
			assert.equal(getSubagentToolAllowlistForTest("exec", [], true).includes("exec_command"), true);
			assert.equal(getSubagentToolAllowlistForTest("exec", [], false).includes("exec_command"), false);
			assert.equal(getSubagentToolAllowlistForTest("exec", ["exec_command"], true).includes("exec_command"), false);
		});

		void it("keeps exec_command that a non-spawning child's tools: names in its --tools allowlist, and deny-tools excludes it", () => {
			assert.deepEqual(getSubagentToolLaunchArgsForTest("read, exec_command", ["subagent"], false), [
				"--tools",
				"read,exec_command,subagent_done,subagent_message,subagent_wait_answer",
				"--exclude-tools",
				"subagent",
			]);
			assert.deepEqual(getSubagentToolLaunchArgsForTest("read, exec_command", ["exec_command"], false).slice(-2), [
				"--exclude-tools",
				"exec_command",
			]);
		});

		void it("opts a child into exec_command only when tools: names it exactly and no deny-tools entry matches it", () => {
			assert.equal(execCommandOptedIn("read, bash, exec_command", []), true);
			assert.equal(execCommandOptedIn("read, exec_*", []), false, "a pattern is not the name");
			assert.equal(execCommandOptedIn("read, *", []), false, "a pattern is not the name");
			assert.equal(execCommandOptedIn("+exec_command", []), true);
			assert.equal(execCommandOptedIn("+exec_command, -exec_command", []), false, "a later -exec_command undoes it");
			assert.equal(execCommandOptedIn("-exec_command, +exec_command", []), true);
			assert.equal(execCommandOptedIn("read, bash", []), false);
			assert.equal(execCommandOptedIn("-exec_command", []), false);
			assert.equal(execCommandOptedIn(undefined, []), false);
			assert.equal(execCommandOptedIn("all", []), false);
			assert.equal(execCommandOptedIn("none", []), false);
			assert.equal(execCommandOptedIn("read, exec_command", ["exec_command"]), false);
			assert.equal(execCommandOptedIn("read, exec_command", ["exec_*"]), false, "a deny pattern wins too");
		});

		void it("keeps subagent_status with the spawning tools so a spawning child can observe its own runs", () => {
			assert.equal(getSubagentToolAllowlistForTest("exec", [], true).includes("subagent_status"), true);
			assert.equal(getSubagentToolAllowlistForTest("exec", [], false).includes("subagent_status"), false);
			assert.equal(
				getSubagentToolAllowlistForTest("exec", ["subagent_status"], true).includes("subagent_status"),
				false,
			);
		});

		void it("keeps subagent_kill available so a spawning child can stop its own runs", () => {
			assert.equal(getSubagentToolAllowlistForTest("exec", [], true).includes("subagent_kill"), true);
			assert.equal(getSubagentToolAllowlistForTest("exec", [], false).includes("subagent_kill"), false);
			assert.equal(getSubagentToolAllowlistForTest("exec", ["subagent_kill"], true).includes("subagent_kill"), false);
		});

		void it("keeps non-requested built-ins out of narrowed child launch allowlists", () => {
			assert.deepEqual(getSubagentToolAllowlistForTest("bash").includes("edit"), false);
			assert.deepEqual(getSubagentToolAllowlistForTest("bash").includes("write"), false);
			assert.deepEqual(getSubagentToolAllowlistForTest(undefined), []);
		});

		void it("treats a tools value without any tool name as an empty allowlist, not as modifiers", () => {
			assert.deepEqual(getSubagentToolLaunchArgsForTest(" , ", []), [
				"--tools",
				"subagent_done,subagent_message,subagent_wait_answer",
			]);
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
			assert.deepEqual(getSubagentToolLaunchArgsForTest("bash", []), [
				"--tools",
				"bash,subagent_done,subagent_message,subagent_wait_answer",
			]);
		});

		void it("passes extension and custom tool names through narrowed child launch allowlists", () => {
			assert.deepEqual(getSubagentToolLaunchArgsForTest("bash,mcp", []), [
				"--tools",
				"bash,mcp,subagent_done,subagent_message,subagent_wait_answer",
			]);
		});

		void it("keeps a denied custom tool in --exclude-tools even when it appears in the allowlist", () => {
			assert.deepEqual(getSubagentToolLaunchArgsForTest("bash,mcp", ["mcp"]), [
				"--tools",
				"bash,mcp,subagent_done,subagent_message,subagent_wait_answer",
				"--exclude-tools",
				"mcp",
			]);
		});

		void it("passes +name/-name lists to Pi as written, without appending protocol tools", () => {
			assert.deepEqual(getSubagentToolLaunchArgsForTest("+codemode, -write"), ["--tools", "+codemode,-write"]);
			assert.deepEqual(getSubagentToolLaunchArgsForTest("+codemode", ["subagent"]), [
				"--tools",
				"+codemode",
				"--exclude-tools",
				"subagent",
			]);
		});

		void it("AC4/AC7: leaves tool arguments for codemode and MCP lists as written and never adds --no-mcp", () => {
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
		void it("keeps the requested npm reference and adds spawning support only for a different package", () => {
			fc.assert(
				fc.property(fc.stringMatching(/^[a-z][a-z0-9]{0,15}$/), (suffix) => {
					for (const [name, needsSpawning] of [
						["pi-subagents", false],
						[`pi-subagents-${suffix}`, true],
						[`@${suffix}/pi-subagents`, true],
					] as const) {
						for (const spec of [
							`npm:${name}`,
							`npm:${name}@3.0.0`,
							`npm:pi-subagents@npm:${name}@3`,
							`npm:alias@npm:${name}`,
						]) {
							const expected = ["--no-extensions", "-e", "/tmp/done.ts", "-e", spec];

							if (needsSpawning) expected.push("-e", getSubagentsExtensionPathForTest());
							assert.deepEqual(getExtensionLaunchArgsForTest([spec], "/tmp/done.ts", true), expected);
						}
					}
				}),
			);
		});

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
