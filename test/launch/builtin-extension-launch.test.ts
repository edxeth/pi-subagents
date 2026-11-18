import type { AgentDefaults } from "../../src/agents/definitions.ts";
import { buildBackgroundLaunchPlan } from "../../src/launch/background.ts";
import { shouldApplyBuiltinToolPolicy } from "../../src/launch/builtin-extensions.ts";
import { buildChildLaunchPlan, type ChildLaunchPlanOptions } from "../../src/launch/child-launch-plan.ts";
import { childRunsParentPi, getPiInvocation } from "../../src/launch/child-command.ts";
import {
	assert,
	createTestDir,
	describe,
	it,
	join,
	mkdirSync,
	SESSION_HEADER,
	writeFileSync,
} from "../support/index.ts";
import { getPersistedSessionParityArgsForTest } from "../support/project.ts";

/** Every launch below runs the parent's own Pi, which is what gates the built-in tool policy on. */
function runWithParentPi(): void {
	delete process.env.PI_SUBAGENT_PI_COMMAND;
}

interface PlannedExtensions {
	cwd: string;
	extensions: string[] | undefined;
	skillLaunchArgs: string[];
}

async function plan(
	agentDefs: AgentDefaults,
	options: Partial<ChildLaunchPlanOptions> = {},
	cwd = createTestDir(),
): Promise<PlannedExtensions> {
	const launch = await buildChildLaunchPlan({
		params: { name: "probe-child", task: "probe", title: "Probe", agent: "probe" },
		agentDefs: { cwdBase: cwd, ...agentDefs },
		parentCwd: cwd,
		parentSessionDir: join(cwd, "parent-sessions"),
		...options,
	});

	return {
		cwd,
		extensions: launch.capability.extensions,
		skillLaunchArgs: launch.capability.skillLaunchPlan.launchArgs,
	};
}

async function extensionsFor(agentDefs: AgentDefaults, options: Partial<ChildLaunchPlanOptions> = {}) {
	return (await plan(agentDefs, options)).extensions;
}

/** Run `body` with `process.argv[1]` pointing at a path that does not exist, so only the `PATH` pi is left. */
async function withoutParentEntrypoint(body: () => void | Promise<void>): Promise<void> {
	const original = process.argv[1];
	process.argv[1] = join(createTestDir(), "no-such-entrypoint.js");

	try {
		await body();
	} finally {
		process.argv[1] = original;
	}
}

void describe("implied built-in extensions in the child launch plan", () => {
	void it("AC1: adds builtin:codemode after a listed extension", async () => {
		runWithParentPi();
		const { cwd, extensions } = await plan({ extensions: "x.ts", tools: "read,codemode" });

		assert.deepEqual(extensions, [join(cwd, "x.ts"), "builtin:codemode"]);
	});

	void it("AC2: adds builtin:codemode and builtin:mcp for an mcp__ entry", async () => {
		runWithParentPi();
		const { cwd, extensions } = await plan({ extensions: "x.ts", tools: "read,codemode,mcp__*" });

		assert.deepEqual(extensions, [join(cwd, "x.ts"), "builtin:codemode", "builtin:mcp"]);
	});

	void it("AC3: adds builtin:tool-search and builtin:mcp for extensions: none", async () => {
		runWithParentPi();

		assert.deepEqual(await extensionsFor({ extensions: "none", tools: "read,tool_search,mcp__fake_deferred__*" }), [
			"builtin:tool-search",
			"builtin:mcp",
		]);
	});

	void it("implies built-ins from a modifier-form tools value", async () => {
		runWithParentPi();

		assert.deepEqual(await extensionsFor({ extensions: "none", tools: "+codemode,-write" }), ["builtin:codemode"]);
		assert.deepEqual(await extensionsFor({ extensions: "none", tools: "+codemode,-codemode" }), []);
	});

	void it("AC4: leaves extensions: omitted and extensions: all alone for every tools form", async () => {
		runWithParentPi();

		const toolForms = [
			"read,codemode",
			"read,bash",
			"read,codemode,mcp__*",
			"all",
			undefined,
			"none",
			"+codemode,-write",
		];

		const cases = [undefined, "all"].flatMap((extensions) => toolForms.map((tools) => ({ extensions, tools })));

		const results = await Promise.all(
			cases.map(async ({ extensions, tools }) => ({
				label: `extensions=${extensions} tools=${tools}`,
				planned: await extensionsFor({ extensions, tools }),
			})),
		);

		for (const { label, planned } of results) assert.equal(planned, undefined, label);
	});

	void it("leaves a list or none alone when tools implies no built-in", async () => {
		runWithParentPi();
		const { cwd, extensions } = await plan({ extensions: "x.ts", tools: "read,bash" });

		assert.deepEqual(extensions, [join(cwd, "x.ts")]);

		const toolForms = ["all", undefined, "none", "read,grep,mcp", "*", "+write"];

		const results = await Promise.all(
			toolForms.map(async (tools) => ({ tools, planned: await extensionsFor({ extensions: "none", tools }) })),
		);

		for (const { tools, planned } of results) assert.deepEqual(planned, [], `tools=${tools}`);
	});

	void it("adds no built-in for a pattern: code* and tool_* under a narrowed list add only what mcp__ implies", async () => {
		runWithParentPi();

		assert.deepEqual(await extensionsFor({ extensions: "none", tools: "read,code*,tool_*" }), []);
		assert.deepEqual(await extensionsFor({ extensions: "none", tools: "read,code*,tool_*,mcp__*" }), ["builtin:mcp"]);
		assert.deepEqual(await extensionsFor({ extensions: "none", tools: "read,*,mcp__*" }), ["builtin:mcp"]);
	});

	void it("AC5: does not imply a built-in whose tool deny-tools removes", async () => {
		runWithParentPi();

		const denyEntries = ["codemode", "code*"];

		const results = await Promise.all(
			denyEntries.map(async (denyTools) => ({
				denyTools,
				planned: await extensionsFor({ extensions: "none", tools: "read,codemode", denyTools }),
			})),
		);

		for (const { denyTools, planned } of results) assert.deepEqual(planned, [], `deny-tools=${denyTools}`);
	});

	void it("AC5: keeps an explicit builtin:codemode even when its tool is denied", async () => {
		runWithParentPi();

		assert.deepEqual(
			await extensionsFor({ extensions: "builtin:codemode", tools: "read,codemode", denyTools: "codemode" }),
			["builtin:codemode"],
		);
	});

	void it("lists an implied built-in once when extensions: already names it", async () => {
		runWithParentPi();

		assert.deepEqual(
			await extensionsFor({ extensions: "builtin:mcp,builtin:codemode", tools: "read,codemode,mcp__*" }),
			["builtin:mcp", "builtin:codemode"],
		);
	});

	void it("does not touch the skill launch arguments when it adds built-ins", async () => {
		runWithParentPi();
		const withBuiltins = await plan({ extensions: "none", tools: "read,codemode,mcp__*" });
		const withoutBuiltins = await plan({ extensions: "none", tools: "read" });

		assert.deepEqual(withBuiltins.extensions, ["builtin:codemode", "builtin:mcp"]);
		assert.deepEqual(withoutBuiltins.extensions, []);
		assert.deepEqual(withBuiltins.skillLaunchArgs, withoutBuiltins.skillLaunchArgs);
	});

	void describe("AC13: gate", () => {
		void it("keeps the list for a Pi older than 1.0.4, prereleases of 1.0.4 included", async () => {
			runWithParentPi();

			const versions = ["0.99.2", "1.0.3", "1.0.4-rc.1"];

			const results = await Promise.all(
				versions.map(async (piVersion) => ({
					piVersion,
					planned: await extensionsFor({ extensions: "none", tools: "read,codemode,mcp__*" }, { piVersion }),
				})),
			);

			for (const { piVersion, planned } of results) assert.deepEqual(planned, [], piVersion);

			assert.deepEqual(await extensionsFor({ extensions: "none", tools: "read,codemode" }, { piVersion: "1.0.4" }), [
				"builtin:codemode",
			]);
		});

		void it("keeps the list when PI_SUBAGENT_PI_COMMAND selects a wrapper", async () => {
			process.env.PI_SUBAGENT_PI_COMMAND = "wrapper-pi --flag";

			assert.deepEqual(await extensionsFor({ extensions: "none", tools: "read,codemode,mcp__*" }), []);
		});

		void it("keeps the list when only the pi on PATH is left", async () => {
			runWithParentPi();

			await withoutParentEntrypoint(async () => {
				assert.deepEqual(await extensionsFor({ extensions: "none", tools: "read,codemode,mcp__*" }), []);
			});
		});

		void it("throws an error that names a malformed Pi version", async () => {
			runWithParentPi();

			await assert.rejects(
				extensionsFor({ extensions: "none", tools: "read,codemode" }, { piVersion: "not-a-version" }),
				/"not-a-version"/,
			);
		});

		void it("does not read the version when extensions: is omitted", async () => {
			runWithParentPi();

			assert.equal(await extensionsFor({ tools: "read,codemode" }, { piVersion: "not-a-version" }), undefined);
		});
	});
});

void describe("the child runs the parent's Pi", () => {
	void it("is true for the parent entrypoint and false for a wrapper or the PATH fallback", async () => {
		runWithParentPi();
		assert.equal(childRunsParentPi(), true);
		assert.equal(shouldApplyBuiltinToolPolicy("1.2.0"), true);
		assert.equal(shouldApplyBuiltinToolPolicy("1.0.3"), false);

		await withoutParentEntrypoint(() => {
			assert.equal(getPiInvocation(["-p"]).command, "pi");
			assert.equal(childRunsParentPi(), false);
			assert.equal(shouldApplyBuiltinToolPolicy("1.2.0"), false);
		});

		process.env.PI_SUBAGENT_PI_COMMAND = "wrapper-pi";
		assert.equal(childRunsParentPi(), false);
		assert.equal(shouldApplyBuiltinToolPolicy("1.2.0"), false);
	});

	void it("treats a blank wrapper override as unset, like getPiInvocation", () => {
		process.env.PI_SUBAGENT_PI_COMMAND = "   ";

		assert.equal(childRunsParentPi(), true);
		assert.equal(getPiInvocation(["-p"]).command, process.execPath);
	});

	void it("is true for a bundled executable that is not node or bun", async () => {
		runWithParentPi();
		const originalExecPath = process.execPath;

		await withoutParentEntrypoint(() => {
			Object.defineProperty(process, "execPath", { value: "/opt/pi/pi-bundled", configurable: true });

			try {
				assert.equal(childRunsParentPi(), true);
				assert.deepEqual(getPiInvocation(["-p"]), { command: "/opt/pi/pi-bundled", args: ["-p"] });
			} finally {
				Object.defineProperty(process, "execPath", { value: originalExecPath, configurable: true });
			}
		});
	});
});

/** Write a background-mode agent file and plan its launch; returns the launch plan and the fixture directory. */
async function planBackgroundLaunch(frontmatter: string[]) {
	const cwd = createTestDir();
	mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
	writeFileSync(
		join(cwd, ".pi", "agents", "probe.md"),
		["---", "name: probe", ...frontmatter, "---", "Probe."].join("\n"),
	);
	const parentSession = join(cwd, "parent.jsonl");
	writeFileSync(parentSession, `${JSON.stringify(SESSION_HEADER)}\n`);

	const backgroundPlan = await buildBackgroundLaunchPlan(
		{ name: "probe-child", title: "Probe child", task: "Probe", agent: "probe" },
		{ cwd, sessionManager: { getSessionFile: () => parentSession, getSessionId: () => "parent-session-id" } },
	);

	return { cwd, backgroundPlan };
}

function argsAfter(args: string[], flag: string): string[] {
	return args.slice(args.indexOf(flag));
}

void describe("implied built-in extensions in the launched child", () => {
	void it("AC2: passes the expanded list as -e arguments, to the persisted metadata, and to the env var", async () => {
		runWithParentPi();

		const { cwd, backgroundPlan } = await planBackgroundLaunch(["extensions: x.ts", "tools: read,codemode,mcp__*"]);

		const { args, launch } = backgroundPlan;
		const extensionArgs = argsAfter(args, "--no-extensions");

		// pi-subagents' own mandatory extension comes first, then the agent's list, then the implied built-ins.
		assert.deepEqual(extensionArgs.slice(0, 2), ["--no-extensions", "-e"]);
		assert.match(extensionArgs[2], /subagent-done\.ts$/);

		assert.deepEqual(extensionArgs.slice(3, 9), [
			"-e",
			join(cwd, "x.ts"),
			"-e",
			"builtin:codemode",
			"-e",
			"builtin:mcp",
		]);

		const expanded = [join(cwd, "x.ts"), "builtin:codemode", "builtin:mcp"];
		assert.deepEqual(launch.launchMetadata.extensions, expanded);
		assert.equal(launch.envVars.PI_SUBAGENT_EXTENSIONS, expanded.join(","));
		assert.equal(args.includes("--no-mcp"), false);
	});

	void it("AC6: a narrowed tools list with flags: --tools keeps its generated arguments and then the flag", async () => {
		runWithParentPi();

		const { backgroundPlan } = await planBackgroundLaunch(["tools: read", "flags: --tools read,codemode"]);
		const toolsArgs = argsAfter(backgroundPlan.args, "--tools");

		// Generated arguments come first and the flag after them, where Pi keeps the last --tools value.
		assert.equal(toolsArgs[0], "--tools");
		assert.match(toolsArgs[1], /^read,subagent_done/);
		const flagIndex = toolsArgs.indexOf("--tools", 1);
		assert.notEqual(flagIndex, -1);
		assert.equal(toolsArgs[flagIndex + 1], "read,codemode");
		assert.equal(backgroundPlan.args.includes("--no-mcp"), false);
		assert.equal(backgroundPlan.args.includes("--no-extensions"), false);
		assert.equal(backgroundPlan.launch.launchMetadata.extensions, undefined);
	});

	void it("AC4: extensions: all leaves the launch arguments without --no-extensions or built-ins", async () => {
		runWithParentPi();

		const frontmatters = [["extensions: all", "tools: read,codemode,mcp__*"], ["tools: read,codemode,mcp__*"]];
		const launches = await Promise.all(frontmatters.map((frontmatter) => planBackgroundLaunch(frontmatter)));

		for (const { backgroundPlan } of launches) {
			assert.equal(backgroundPlan.args.includes("--no-extensions"), false);
			assert.equal(
				backgroundPlan.args.some((arg) => arg.startsWith("builtin:")),
				false,
			);
			assert.equal(backgroundPlan.args.includes("--no-mcp"), false);
			assert.equal(backgroundPlan.launch.envVars.PI_SUBAGENT_EXTENSIONS, undefined);
		}
	});

	void it("AC13: a wrapper command leaves the arguments exactly as the agent file spells them", async () => {
		process.env.PI_SUBAGENT_PI_COMMAND = "wrapper-pi";

		const { cwd, backgroundPlan } = await planBackgroundLaunch(["extensions: x.ts", "tools: read,codemode,mcp__*"]);

		const extensionArgs = argsAfter(backgroundPlan.args, "--no-extensions");

		assert.deepEqual(extensionArgs.slice(3, 5), ["-e", join(cwd, "x.ts")]);
		assert.equal(
			backgroundPlan.args.some((arg) => arg.startsWith("builtin:")),
			false,
		);

		assert.deepEqual(backgroundPlan.launch.launchMetadata.extensions, [join(cwd, "x.ts")]);
	});
});

void describe("persisted launch arguments", () => {
	void it("AC6: a resume keeps a narrowed tools list and then the flags: --tools override, with no --no-mcp", async () => {
		const args = await getPersistedSessionParityArgsForTest({
			version: 1,
			timestamp: "2026-10-15T00:00:00.000Z",
			name: "narrowed-child",
			mode: "background",
			sessionMode: "lineage-only",
			parentClosePolicy: "terminate",
			async: true,
			trustProject: false,
			tools: "read",
			denyTools: [],
			noContextFiles: false,
			noSession: false,
			agentConfigDir: "/tmp",
			cwd: "/tmp",
			boundarySystemPrompt: true,
			flags: "--tools read,codemode",
		});

		assert.deepEqual(args, [
			"--tools",
			"read,subagent_done,subagent_message,subagent_wait_answer",
			"--no-approve",
			"--tools",
			"read,codemode",
		]);
	});
});
