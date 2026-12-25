import * as fc from "fast-check";
import { assert, describe, it } from "../../../test/support/index.ts";
import { filterToolNames, getDeniedToolNames } from "../../../test/support/project.ts";
import { execCommandOptedIn, getSubagentToolsError } from "../policy.ts";
import { getToolsValueWarnings } from "../tools-value-warnings.ts";
import {
	toolAllowlistFor,
	toolModeDeniedNames,
	toolLaunchArgsFor,
	isSpawningAllowedWithBudget,
} from "../../../test/support/launch-plans.ts";
import { CHILD_EXTENSION_PATH, getExtensionLaunchArgs, SUBAGENTS_EXTENSION_PATH } from "../../launch/extensions.ts";

function typoWarning(tools: string | undefined) {
	return getToolsValueWarnings(tools, null)[0] ?? null;
}

function typoOf(builtin: string) {
	return new RegExp(`^Warning: .*may be a typo of built-in "${builtin}"`);
}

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

		void it("does not let an allowlist of only unknown names fall back to default tools", () => {
			assert.deepEqual(toolLaunchArgsFor("removed_tool", []), [
				"--tools",
				"removed_tool,subagent_done,subagent_message,subagent_wait_answer",
			]);
			assert.deepEqual(toolLaunchArgsFor("removed_tool", ["caller_ping", "subagent_done"]), [
				"--tools",
				"removed_tool,subagent_message,subagent_wait_answer",
				"--exclude-tools",
				"caller_ping,subagent_done",
			]);
		});

		void it("removes denied subagent protocol tools from the launch allowlist", () => {
			assert.deepEqual(toolAllowlistFor("bash,read", ["subagent_done"]), [
				"bash",
				"read",
				"subagent_message",
				"subagent_wait_answer",
			]);
		});

		void it("keeps the spawning tools, subagent_status and exec_command (ADR 0007) available to a narrowed tools list when the agent has a spawn grant", () => {
			assert.deepEqual(toolAllowlistFor("exec", [], true), [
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

		void it("keeps spawning tools out of a narrowed tools list without a spawn grant", () => {
			assert.deepEqual(toolAllowlistFor("exec", ["subagent", "subagent_resume"], false), [
				"exec",
				"subagent_done",
				"subagent_message",
				"subagent_wait_answer",
			]);
		});

		void it("lets deny-tools remove any granted spawning tool or protocol tool from the narrowed allowlist", () => {
			const granted = toolAllowlistFor("exec", [], true).slice(1);

			for (const denied of granted) {
				assert.deepEqual(
					toolAllowlistFor("exec", [denied], true),
					["exec", ...granted.filter((name) => name !== denied)],
					denied,
				);
			}
		});

		void it("keeps exec_command that a non-spawning child's tools: names in its --tools allowlist, and deny-tools excludes it", () => {
			assert.deepEqual(toolLaunchArgsFor("read, exec_command", ["subagent"], false), [
				"--tools",
				"read,exec_command,subagent_done,subagent_message,subagent_wait_answer",
				"--exclude-tools",
				"subagent",
			]);
			assert.deepEqual(toolLaunchArgsFor("read, exec_command", ["exec_command"], false).slice(-2), [
				"--exclude-tools",
				"exec_command",
			]);
		});

		void it("does not opt a child into exec_command when tools: is omitted, all or none", () => {
			for (const tools of [undefined, "all", "none"]) assert.equal(execCommandOptedIn(tools, []), false, tools);
		});

		void it("treats a tools value without any tool name as an empty allowlist, not as modifiers", () => {
			assert.deepEqual(toolLaunchArgsFor(" , ", []), [
				"--tools",
				"subagent_done,subagent_message,subagent_wait_answer",
			]);
		});

		void it("maps omitted and all tools to default launch behavior", () => {
			assert.deepEqual(toolLaunchArgsFor(undefined), []);
			assert.deepEqual(toolLaunchArgsFor("all"), []);
			assert.deepEqual(toolLaunchArgsFor(" all "), []);
			assert.deepEqual(toolLaunchArgsFor("all", ["bash"]), ["--exclude-tools", "bash"]);
		});

		void it("maps tools none to no built-in tools while preserving extension tools", () => {
			assert.deepEqual(toolAllowlistFor("none"), []);
			assert.deepEqual(toolLaunchArgsFor("none"), ["--no-builtin-tools"]);
			assert.deepEqual(toolLaunchArgsFor("none", ["read", "subagent"]), [
				"--no-builtin-tools",
				"--exclude-tools",
				"read,subagent",
			]);
			assert.deepEqual(toolModeDeniedNames("none"), [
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

		void it("keeps a denied custom tool in --exclude-tools even when it appears in the allowlist", () => {
			assert.deepEqual(toolLaunchArgsFor("bash,mcp", ["mcp"]), [
				"--tools",
				"bash,mcp,subagent_done,subagent_message,subagent_wait_answer",
				"--exclude-tools",
				"mcp",
			]);
		});

		void it("passes +name/-name lists to Pi as written, without appending protocol tools", () => {
			assert.deepEqual(toolLaunchArgsFor("+codemode, -write"), ["--tools", "+codemode,-write"]);
			assert.deepEqual(toolLaunchArgsFor("+codemode", ["subagent"]), [
				"--tools",
				"+codemode",
				"--exclude-tools",
				"subagent",
			]);
		});

		void it("passes built-in, extension and MCP names as written, followed by the protocol tools and nothing else", () => {
			assert.deepEqual(toolLaunchArgsFor("read,codemode,mcp__*", []), [
				"--tools",
				"read,codemode,mcp__*,subagent_done,subagent_message,subagent_wait_answer",
			]);

			assert.deepEqual(toolLaunchArgsFor("read,bridge", []), [
				"--tools",
				"read,bridge,subagent_done,subagent_message,subagent_wait_answer",
			]);

			assert.deepEqual(toolLaunchArgsFor("read", []), [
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
			assert.equal(typoWarning("read*,ls*"), null);
			assert.equal(typoWarning("-bash,+codemode"), null);
			assert.match(typoWarning("+edti") ?? "", typoOf("edit"));
		});

		void it("warns (non-blocking) on a likely built-in typo instead of letting Pi silently drop it", () => {
			assert.match(typoWarning("read,edti") ?? "", /^Warning: tool "edti" in tools: may be a typo of built-in "edit"/);

			assert.match(typoWarning("rerd") ?? "", typoOf("read"));
			assert.match(typoWarning("wr1te") ?? "", typoOf("write"));
			assert.match(typoWarning("reads") ?? "", typoOf("read"));
		});

		void it("does not flag legitimate custom/extension tool names as built-in typos", () => {
			assert.equal(typoWarning("read,mcp"), null);
			assert.equal(typoWarning("reader"), null);
			assert.equal(typoWarning("subagent_message"), null);
			assert.equal(typoWarning("all"), null);
			assert.equal(typoWarning("none"), null);
			assert.equal(typoWarning(undefined), null);
		});
	});

	void describe("child spawn grant detection", () => {
		void it("treats a positive child budget as a spawn grant", () => {
			assert.equal(isSpawningAllowedWithBudget(1), true);
		});

		void it("treats a null budget as no grant", () => {
			assert.equal(isSpawningAllowedWithBudget(null), false);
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
							const expected = ["--no-extensions", "-e", CHILD_EXTENSION_PATH, "-e", spec];

							if (needsSpawning) expected.push("-e", SUBAGENTS_EXTENSION_PATH);
							assert.deepEqual(getExtensionLaunchArgs([spec], true), expected);
						}
					}
				}),
			);
		});

		void it("leaves the extension list alone for a child without a spawn grant", () => {
			assert.deepEqual(getExtensionLaunchArgs(["npm:pi-fancy-footer"], false), [
				"--no-extensions",
				"-e",
				CHILD_EXTENSION_PATH,
				"-e",
				"npm:pi-fancy-footer",
			]);
		});

		void it("does not force-load pi-subagents twice when the list names it by its path", () => {
			assert.deepEqual(getExtensionLaunchArgs(["/home/u/.pi/agent/extensions/pi-subagents/src/index.ts"], true), [
				"--no-extensions",
				"-e",
				CHILD_EXTENSION_PATH,
				"-e",
				"/home/u/.pi/agent/extensions/pi-subagents/src/index.ts",
			]);
		});

		void it("keeps inherited extensions untouched when the agent sets no extensions list", () => {
			assert.deepEqual(getExtensionLaunchArgs(undefined, true), ["-e", CHILD_EXTENSION_PATH]);
		});
	});
});
