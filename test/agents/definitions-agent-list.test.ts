import {
	afterEach,
	assert,
	createTestDir,
	describe,
	it,
	join,
	loadAgentDefaultsForTest,
	mkdirSync,
	writeFileSync,
} from "../support/index.ts";
import { extensionContext } from "../support/extension-context.ts";
import {
	getAgentListEntriesForTest,
	getAgentListSignatureForTest,
	getEffectiveAgentDefinitionsForTest,
	getExtensionLaunchArgsForTest,
	renderAgentListReminderForTest,
	resetSubagentStateForTest,
	resolveDenyToolsForTest,
	resolveEffectiveSessionModeForTest,
	resolveSubagentBlockingForTest,
	resolveSubagentExtensionsForTest,
	resolveTaskSessionModeForTest,
	subagentsExtension,
} from "../support/project.ts";
import { SubagentsExtensionHost } from "../support/subagents-extension-host.ts";
import { rosterField } from "../support/roster-field.ts";

/** The extension registers nothing without a named agent; give it one in a private agent dir, never the developer's. */
function useAgentDirWithOneAgent(): void {
	const configDir = join(createTestDir(), "agent-root");
	mkdirSync(join(configDir, "agents"), { recursive: true });
	writeFileSync(join(configDir, "agents", "worker.md"), "---\nname: worker\ndescription: Do work\n---\n\nWorker body.");
	process.env.PI_CODING_AGENT_DIR = configDir;
}

void describe("agent definitions and catalog", () => {
	afterEach(() => {
		resetSubagentStateForTest();
	});

	void it("reads extensions from extensions frontmatter", () => {
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		const agentsDir = join(configDir, "agents");
		mkdirSync(agentsDir, { recursive: true });
		writeFileSync(
			join(agentsDir, "tester.md"),
			`---\nname: tester\nextensions: ./extensions/caveman.ts, npm:@foo/bar, https://example.com/ext.ts\n---\n\nYou are the tester.`,
		);
		process.env.PI_CODING_AGENT_DIR = configDir;

		const defs = loadAgentDefaultsForTest("tester");
		assert.equal(defs?.extensions, "./extensions/caveman.ts, npm:@foo/bar, https://example.com/ext.ts");
		assert.deepEqual(resolveSubagentExtensionsForTest(defs), [
			join(configDir, "extensions", "caveman.ts"),
			"npm:@foo/bar",
			"https://example.com/ext.ts",
		]);
		assert.deepEqual(getExtensionLaunchArgsForTest(resolveSubagentExtensionsForTest(defs), "/tmp/subagent-done.ts"), [
			"--no-extensions",
			"-e",
			"/tmp/subagent-done.ts",
			"-e",
			join(configDir, "extensions", "caveman.ts"),
			"-e",
			"npm:@foo/bar",
			"-e",
			"https://example.com/ext.ts",
		]);
	});

	void it("allows extensions none to launch child with only mandatory internal extension", () => {
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		const agentsDir = join(configDir, "agents");
		mkdirSync(agentsDir, { recursive: true });
		writeFileSync(
			join(agentsDir, "tester.md"),
			`---\nname: tester\nextensions: none\nskills: research, exa\n---\n\nYou are the tester.`,
		);
		process.env.PI_CODING_AGENT_DIR = configDir;

		const defs = loadAgentDefaultsForTest("tester");
		assert.equal(defs?.extensions, "none");
		assert.deepEqual(resolveSubagentExtensionsForTest(defs), []);
		assert.deepEqual(getExtensionLaunchArgsForTest(resolveSubagentExtensionsForTest(defs), "/tmp/subagent-done.ts"), [
			"--no-extensions",
			"-e",
			"/tmp/subagent-done.ts",
		]);
	});

	void it("treats extensions all as the default extension set", () => {
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		const agentsDir = join(configDir, "agents");
		mkdirSync(agentsDir, { recursive: true });
		writeFileSync(join(agentsDir, "tester.md"), `---\nname: tester\nextensions: all\n---\n\nYou are the tester.`);
		process.env.PI_CODING_AGENT_DIR = configDir;

		const defs = loadAgentDefaultsForTest("tester");
		assert.equal(defs?.extensions, "all");
		assert.equal(resolveSubagentExtensionsForTest(defs), undefined);
		assert.deepEqual(getExtensionLaunchArgsForTest(resolveSubagentExtensionsForTest(defs), "/tmp/subagent-done.ts"), [
			"-e",
			"/tmp/subagent-done.ts",
		]);
	});

	void it("rejects legacy extensions disable aliases", () => {
		for (const value of ["false", "off", "[]"]) {
			assert.throws(
				() =>
					resolveSubagentExtensionsForTest({
						extensions: value,
					}),
				/Use "all", "none", or a comma-separated extension allowlist/,
			);
		}
	});

	void it("reads skills and inject-skills from frontmatter", () => {
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		const agentsDir = join(configDir, "agents");
		mkdirSync(agentsDir, { recursive: true });
		writeFileSync(
			join(agentsDir, "tester.md"),
			`---\nname: tester\nskill: debugger\nskills: pua\ninject-skills: pua, torpathy\n---\n\nYou are the tester.`,
		);
		process.env.PI_CODING_AGENT_DIR = configDir;

		const defs = loadAgentDefaultsForTest("tester");
		assert.equal(defs?.skills, "pua");
		assert.equal(defs?.injectSkills, "pua, torpathy");
	});

	void it("parses session-mode frontmatter", () => {
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		const agentsDir = join(configDir, "agents");
		mkdirSync(agentsDir, { recursive: true });
		process.env.PI_CODING_AGENT_DIR = configDir;

		writeFileSync(
			join(agentsDir, "tester.md"),
			`---\nname: tester\nsession-mode: lineage-only\n---\n\nYou are the tester.`,
		);

		const defs = loadAgentDefaultsForTest("tester");
		assert.equal(defs?.sessionMode, "lineage-only");
		assert.equal(resolveEffectiveSessionModeForTest({ agent: "tester" }, defs), "lineage-only");
		assert.equal(resolveTaskSessionModeForTest(defs), "lineage-only");

		assert.equal(resolveEffectiveSessionModeForTest({ agent: "default" }, null), "lineage-only");
		assert.equal(resolveTaskSessionModeForTest(null), "lineage-only");
		assert.equal(
			resolveTaskSessionModeForTest({
				sessionMode: "lineage-only",
				noSession: true,
			}),
			"fork",
		);
	});

	void it("keeps unrecognized enum and boolean frontmatter values off", () => {
		// Fail-closed contract: a misspelled literal must not silently enable a
		// launch mode, lifecycle flag, or parent-close policy.
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		const agentsDir = join(configDir, "agents");
		mkdirSync(agentsDir, { recursive: true });
		process.env.PI_CODING_AGENT_DIR = configDir;

		writeFileSync(
			join(agentsDir, "fuzzy.md"),
			`---\nname: fuzzy\nmode: backgroun\nsession-mode: standalonee\nparent-close-policy: termaite\nsystem-prompt-mode: replce\ntask-expansion: shll\nenabled: maybe\nasync: yes\nauto-exit: 1\nallow-model-override: TRUE\nno-context-files: on\nno-session: y\ntrust-project: affirmative\nreport-context-usage: enabled\n---\n\nYou are fuzzy.`,
		);

		const defs = loadAgentDefaultsForTest("fuzzy");
		assert.ok(defs);
		assert.equal(defs?.mode, undefined);
		assert.equal(defs?.sessionMode, undefined);
		assert.equal(defs?.parentClosePolicy, undefined);
		assert.equal(defs?.systemPromptMode, undefined);
		assert.equal(defs?.taskExpansion, undefined);
		// Only the literal "false" disables; only the literal "true" enables.
		assert.equal(defs?.enabled, true);
		assert.equal(defs?.async, false);
		assert.equal(defs?.autoExit, false);
		assert.equal(defs?.allowModelOverride, false);
		assert.equal(defs?.noContextFiles, false);
		assert.equal(defs?.noSession, false);
		assert.equal(defs?.trustProject, false);
		assert.equal(defs?.reportContextUsage, false);
	});

	void it("reads timeout and keeps the default session mode beside leftover fork and blocking keys", () => {
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		const agentsDir = join(configDir, "agents");
		mkdirSync(agentsDir, { recursive: true });
		process.env.PI_CODING_AGENT_DIR = configDir;

		writeFileSync(
			join(agentsDir, "legacy.md"),
			`---\nname: legacy\nfork: true\nblocking: true\ntimeout: 30\n---\n\nLegacy body.`,
		);

		const defs = loadAgentDefaultsForTest("legacy");
		assert.ok(defs);
		assert.equal(defs?.sessionMode, undefined);
		assert.equal(resolveEffectiveSessionModeForTest({ agent: "legacy" }, defs), "lineage-only");
		assert.equal(
			resolveSubagentBlockingForTest({}, defs),
			false,
			"a leftover blocking key does not make the child synchronous",
		);
		assert.equal(defs?.timeout, 30);
	});

	void it("skips disabled agents and falls back to the next available definition", () => {
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		const agentsDir = join(configDir, "agents");
		const projectAgentsDir = join(dir, ".pi", "agents");
		mkdirSync(agentsDir, { recursive: true });
		mkdirSync(projectAgentsDir, { recursive: true });
		writeFileSync(
			join(agentsDir, "tester.md"),
			`---\nname: tester\ndescription: Global tester\nmode: background\n---\n\nYou are the global tester.`,
		);
		writeFileSync(
			join(projectAgentsDir, "tester.md"),
			`---\nname: tester\nenabled: false\ndescription: Disabled local tester\nmode: interactive\n---\n\nYou are the disabled local tester.`,
		);
		process.env.PI_CODING_AGENT_DIR = configDir;

		const defs = loadAgentDefaultsForTest("tester", null, dir);
		assert.equal(defs?.mode, "background");
		assert.equal(defs?.cwdBase, configDir);
	});

	void it("removes one pair of matching quotes around a description", () => {
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		const agentsDir = join(configDir, "agents");
		mkdirSync(agentsDir, { recursive: true });
		process.env.PI_CODING_AGENT_DIR = configDir;

		const cases = {
			double: '"Reviews changes: a diff or a plan"',
			single: "'Finds files and flows'",
			inner: "\"Says 'not for' and keeps it\"",
			mixed: "\"Starts with one quote and ends with another'",
			open: '"Has only an opening quote',
			plain: "Has no quotes",
			lone: '"',
		};

		for (const [name, description] of Object.entries(cases)) {
			writeFileSync(join(agentsDir, `${name}.md`), `---\nname: ${name}\ndescription: ${description}\n---\n\nBody.`);
		}

		const descriptions = Object.fromEntries(
			getEffectiveAgentDefinitionsForTest(dir).map((entry) => [entry.name, entry.description]),
		);

		assert.deepEqual(descriptions, {
			double: "Reviews changes: a diff or a plan",
			single: "Finds files and flows",
			inner: "Says 'not for' and keeps it",
			mixed: "\"Starts with one quote and ends with another'",
			open: '"Has only an opening quote',
			plain: "Has no quotes",
			lone: '"',
		});
	});

	void it("discovers project-scoped agents only from .pi/agents in cwd", () => {
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		mkdirSync(join(configDir, "agents"), { recursive: true });
		process.env.PI_CODING_AGENT_DIR = configDir;
		const ignoredProjectConfigAgentsDir = join(dir, ".pi", "agent", "agents");
		const projectAgentsDir = join(dir, ".pi", "agents");
		mkdirSync(ignoredProjectConfigAgentsDir, { recursive: true });
		mkdirSync(projectAgentsDir, { recursive: true });
		writeFileSync(
			join(ignoredProjectConfigAgentsDir, "ignored.md"),
			`---\nname: ignored\ndescription: Wrong project config path\nmode: background\n---\n\nYou are ignored.`,
		);
		writeFileSync(
			join(projectAgentsDir, "local.md"),
			`---\nname: local\ndescription: Project local\nmode: background\n---\n\nYou are local.`,
		);

		const defs = getEffectiveAgentDefinitionsForTest(dir);
		assert.deepEqual(
			defs.map((entry) => entry.name),
			["local"],
		);
		assert.equal(defs[0].source, "project");
		assert.equal(defs[0].cwdBase, dir);
	});

	void it("resolves the effective agent set deterministically after overrides", () => {
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		const agentsDir = join(configDir, "agents");
		const projectAgentsDir = join(dir, ".pi", "agents");
		mkdirSync(agentsDir, { recursive: true });
		mkdirSync(projectAgentsDir, { recursive: true });
		process.env.PI_CODING_AGENT_DIR = configDir;

		writeFileSync(
			join(agentsDir, "zeta.md"),
			`---\nname: zeta\ndescription: Global zeta\nmode: background\n---\n\nYou are zeta.`,
		);
		writeFileSync(
			join(agentsDir, "alpha.md"),
			`---\nname: alpha\ndescription: Global alpha\nmode: background\n---\n\nYou are alpha.`,
		);
		writeFileSync(
			join(projectAgentsDir, "middle.md"),
			`---\nname: middle\ndescription: Project middle\nmode: interactive\n---\n\nYou are middle.`,
		);
		writeFileSync(
			join(projectAgentsDir, "zeta.md"),
			`---\nname: zeta\ndescription: Project zeta\nmode: interactive\n---\n\nYou are project zeta.`,
		);

		const defs = getEffectiveAgentDefinitionsForTest(dir);
		assert.deepEqual(
			defs.map((entry) => entry.name),
			["alpha", "middle", "zeta"],
		);
		assert.deepEqual(
			defs.map((entry) => entry.source),
			["global", "project", "project"],
		);
		assert.equal(defs.at(-1)?.description, "Project zeta");
		assert.equal(defs.at(-1)?.mode, "interactive");
	});

	void it("uses descriptions for ambient catalog eligibility", () => {
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		const agentsDir = join(configDir, "agents");
		const projectAgentsDir = join(dir, ".pi", "agents");
		mkdirSync(agentsDir, { recursive: true });
		mkdirSync(projectAgentsDir, { recursive: true });
		process.env.PI_CODING_AGENT_DIR = configDir;

		writeFileSync(
			join(agentsDir, "global-agent.md"),
			`---\nname: global-agent\ndescription: Use the global route\nmode: background\nsession-mode: fork\n---\n\nGlobal body.`,
		);
		writeFileSync(
			join(agentsDir, "description-only.md"),
			`---\nname: description-only\ndescription: Fallback description\nmode: interactive\nsession-mode: lineage-only\n---\n\nDescription body.`,
		);
		writeFileSync(
			join(agentsDir, "disabled.md"),
			`---\nname: disabled\nenabled: false\ndescription: Should never appear\n---\n\nDisabled body.`,
		);
		writeFileSync(
			join(projectAgentsDir, "project-agent.md"),
			`---\nname: project-agent\ndescription: Project description\nmode: interactive\n---\n\nProject body.`,
		);
		writeFileSync(
			join(projectAgentsDir, "hidden-agent.md"),
			`---\nname: hidden-agent\nmode: background\n---\n\nHidden body.`,
		);
		writeFileSync(
			join(projectAgentsDir, "lenient-enabled.md"),
			`---\nname: lenient-enabled\nenabled: maybe\ndescription: Lenient enabled fallback\n---\n\nLenient body.`,
		);

		const defs = getEffectiveAgentDefinitionsForTest(dir);
		assert.equal(defs.find((entry) => entry.name === "project-agent")?.description, "Project description");
		assert.equal(defs.find((entry) => entry.name === "global-agent")?.description, "Use the global route");
		assert.equal(
			defs.some((entry) => entry.name === "disabled"),
			false,
		);
		assert.equal(
			defs.some((entry) => entry.name === "lenient-enabled"),
			true,
		);

		const ambient = getAgentListEntriesForTest(dir);
		assert.deepEqual(
			ambient.map((entry) => entry.name),
			["description-only", "global-agent", "lenient-enabled", "project-agent"],
		);
		assert.equal(ambient.find((entry) => entry.name === "project-agent")?.description, "Project description");
		assert.equal(ambient.find((entry) => entry.name === "description-only")?.description, "Fallback description");
		assert.equal(ambient.find((entry) => entry.name === "description-only")?.sessionMode, "lineage-only");
		assert.equal(ambient.find((entry) => entry.name === "global-agent")?.sessionMode, "fork");
		assert.equal(ambient.find((entry) => entry.name === "project-agent")?.sessionMode, "lineage-only");
		assert.equal(
			ambient.some((entry) => entry.name === "hidden-agent"),
			false,
		);
	});

	void it("renders compact allowed model choices in the ambient catalog", () => {
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		const agentsDir = join(configDir, "agents");
		mkdirSync(agentsDir, { recursive: true });
		process.env.PI_CODING_AGENT_DIR = configDir;

		writeFileSync(
			join(agentsDir, "reviewer.md"),
			`---\nname: reviewer\ndescription: Review changes\nmode: background\nmodel: zai-messages/glm-5.1\nthinking: high\nallow-model-override: true\nallowed-models: openai-ws/gpt-5.5:low, nahcrof/glm-5.1:off\n---\n\nReviewer body.`,
		);
		writeFileSync(
			join(agentsDir, "scout.md"),
			`---\nname: scout\ndescription: Inspect files\nmode: background\n---\n\nScout body.`,
		);

		const defs = loadAgentDefaultsForTest("reviewer");
		assert.equal(defs?.allowedModels, "openai-ws/gpt-5.5:low, nahcrof/glm-5.1:off");

		const entries = getAgentListEntriesForTest(dir);
		const reminder = renderAgentListReminderForTest(entries);
		assert.match(reminder, /default_model: zai-messages\/glm-5\.1:high/);
		assert.match(reminder, /models: zai-messages\/glm-5\.1:high \| openai-ws\/gpt-5\.5:low \| nahcrof\/glm-5\.1:off/);
		// Both agents behave alike, so the roster states the behavior once and the model line follows the description.
		assert.match(reminder, /- `scout`: Inspect files\n {2}models: any model ref/);
		assert.match(reminder, /`models:` lists accepted overrides/);

		const firstSignature = getAgentListSignatureForTest(entries);
		writeFileSync(
			join(agentsDir, "reviewer.md"),
			`---\nname: reviewer\ndescription: Review changes\nmode: background\nmodel: zai-messages/glm-5.1:high\nallow-model-override: true\nallowed-models: anthropic-kiro/claude-opus-4-8-thinking:xhigh\n---\n\nReviewer body.`,
		);
		assert.notEqual(firstSignature, getAgentListSignatureForTest(getAgentListEntriesForTest(dir)));
	});

	void it("renders open model overrides when allow-model-override is true without allowed-models", () => {
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		const agentsDir = join(configDir, "agents");
		mkdirSync(agentsDir, { recursive: true });
		process.env.PI_CODING_AGENT_DIR = configDir;

		writeFileSync(
			join(agentsDir, "debugger.md"),
			`---\nname: debugger\ndescription: Diagnose failures\nmodel: openai-cpa/gpt-5.6-sol\nthinking: max\nallow-model-override: true\n---\n\nDebugger body.`,
		);

		const reminder = renderAgentListReminderForTest(getAgentListEntriesForTest(dir));
		assert.match(reminder, /default_model: openai-cpa\/gpt-5\.6-sol:max/);
		assert.match(reminder, /models: any model ref/);
		assert.match(reminder, /`models: any model ref` accepts any available model/);
	});

	void it("hides selectable models when allow-model-override is false", () => {
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		const agentsDir = join(configDir, "agents");
		mkdirSync(agentsDir, { recursive: true });
		process.env.PI_CODING_AGENT_DIR = configDir;

		writeFileSync(
			join(agentsDir, "reviewer.md"),
			`---\nname: reviewer\ndescription: Review changes\nmode: background\nmodel: zai-messages/glm-5.1:high\nallow-model-override: false\nallowed-models: openai-ws/gpt-5.5:low\n---\n\nReviewer body.`,
		);

		const reminder = renderAgentListReminderForTest(getAgentListEntriesForTest(dir));
		assert.doesNotMatch(reminder, /\n {2}models:/);
		assert.match(reminder, /no `models:` line ignores model and thinking overrides/);
	});

	void it("renders the completion contract to match each child's actual exit path", () => {
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		const agentsDir = join(configDir, "agents");
		mkdirSync(agentsDir, { recursive: true });
		process.env.PI_CODING_AGENT_DIR = configDir;

		writeFileSync(
			join(agentsDir, "pairing.md"),
			`---\nname: pairing\ndescription: Interactive agent without auto-exit\nmode: interactive\n---\n\nBody.`,
		);
		writeFileSync(
			join(agentsDir, "fire-and-forget.md"),
			`---\nname: fire-and-forget\ndescription: Interactive agent with auto-exit\nmode: interactive\nauto-exit: true\n---\n\nBody.`,
		);
		writeFileSync(
			join(agentsDir, "runner.md"),
			`---\nname: runner\ndescription: Background agent without auto-exit\nmode: background\n---\n\nBody.`,
		);
		writeFileSync(
			join(agentsDir, "pinned-open.md"),
			`---\nname: pinned-open\ndescription: Background agent with explicit auto-exit false\nmode: background\nauto-exit: false\n---\n\nBody.`,
		);
		writeFileSync(
			join(agentsDir, "no-mode.md"),
			`---\nname: no-mode\ndescription: Agent with no mode field\n---\n\nBody.`,
		);

		const reminder = renderAgentListReminderForTest(getAgentListEntriesForTest(dir));

		// `rosterField` reads one agent's own block, then the line the roster states once for the other entries, so
		// an assertion cannot pass on the next agent's completion line.
		// Interactive children without `auto-exit` are told to stay open for the
		// operator and never receive `subagent_done`, so their results only
		// arrive after the pane is closed. The roster must not promise otherwise.
		// An omitted `mode` takes the interactive launch path as well.
		assert.equal(rosterField(reminder, "pairing", "completion"), "human_or_agent_must_finish");
		assert.equal(rosterField(reminder, "no-mode", "completion"), "human_or_agent_must_finish");
		assert.equal(rosterField(reminder, "fire-and-forget", "completion"), "exits_automatically");
		// Background children must call `subagent_done` themselves, so the
		// default contract stays exits_automatically for them.
		assert.equal(rosterField(reminder, "runner", "completion"), "exits_automatically");
		assert.equal(rosterField(reminder, "pinned-open", "completion"), "human_or_agent_must_finish");
	});

	void it("defaults spawning to false for named agent definitions", () => {
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		const agentsDir = join(configDir, "agents");
		mkdirSync(agentsDir, { recursive: true });
		process.env.PI_CODING_AGENT_DIR = configDir;

		writeFileSync(join(agentsDir, "worker.md"), `---\nname: worker\ndescription: Do focused work\n---\n\nWorker body.`);
		writeFileSync(
			join(agentsDir, "coordinator.md"),
			`---\nname: coordinator\ndescription: Coordinate work\nspawning: true\n---\n\nCoordinator body.`,
		);

		const defs = getEffectiveAgentDefinitionsForTest(dir);
		const worker = defs.find((entry) => entry.name === "worker");
		const coordinator = defs.find((entry) => entry.name === "coordinator");
		assert.equal(worker?.spawning, false);
		assert.equal(coordinator?.spawning, true);
		assert.deepEqual([...resolveDenyToolsForTest(worker ?? null)].toSorted(), [
			"subagent",
			"subagent_kill",
			"subagent_resume",
		]);
		assert.deepEqual([...resolveDenyToolsForTest(coordinator ?? null)], []);
	});

	void it("keeps catalog signatures stable until the effective ambient catalog changes", () => {
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		const agentsDir = join(configDir, "agents");
		mkdirSync(agentsDir, { recursive: true });
		process.env.PI_CODING_AGENT_DIR = configDir;

		writeFileSync(
			join(agentsDir, "reviewer.md"),
			`---\nname: reviewer\ndescription: Review changes for regressions\nmode: background\n---\n\nReviewer body.`,
		);

		const first = getAgentListEntriesForTest(dir);
		const second = getAgentListEntriesForTest(dir);
		assert.equal(getAgentListSignatureForTest(first), getAgentListSignatureForTest(second));

		writeFileSync(
			join(agentsDir, "reviewer.md"),
			`---\nname: reviewer\ndescription: Review critical changes for regressions\nmode: background\n---\n\nReviewer body.`,
		);

		const changed = getAgentListEntriesForTest(dir);
		assert.notEqual(getAgentListSignatureForTest(first), getAgentListSignatureForTest(changed));
	});

	void it("registers conservative delegation guidance on the subagent tool", async () => {
		useAgentDirWithOneAgent();
		const host = new SubagentsExtensionHost();
		subagentsExtension(host.api);

		const tool = host.tools.get("subagent");
		assert.ok(tool);
		assert.ok(tool.promptSnippet);
		assert.match(tool.description, /Launch subagents from agents in the subagent roster/);
		assert.match(tool.description, /Never infer them from quality, depth, urgency, safety, or cost language/);
		assert.match(tool.promptSnippet, /separate Pi processes that work outside this chat turn/);
		assert.match(tool.promptSnippet, /Follow the roster fields; <subagent-rules> defines them/);
		assert.match(tool.promptSnippet, /make one call with children/);
		assert.match(tool.promptSnippet, /If the user names several agents, launch each named agent exactly once/);
		assert.match(tool.promptSnippet, /Do not substitute one agent for another/);
		assert.match(tool.promptSnippet, /Translate the user.s request into each subagent.s task/);
		assert.match(tool.promptSnippet, /do not change the work because of the agent name/);
		assert.match(
			tool.promptSnippet,
			/Write non-trivial tasks in Markdown with objective, scope, relevant files\/facts, constraints, and requested output/,
		);
		assert.match(tool.promptSnippet, /Do quick answers, simple file reads, and tiny one-shot edits yourself/);
		assert.match(
			tool.promptSnippet,
			/Do not redo delegated work\. Do not claim its findings before the report appears/,
		);
		assert.match(
			tool.promptSnippet,
			/After a tool_return=later_message launch, the runtime may stop after this tool batch/,
		);
		assert.doesNotMatch(tool.promptSnippet, /PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN/);

		await host.shutdownSession(extensionContext());
	});

	void it("registers opt-out delegation guidance when coordinator-only turn stop is disabled", async () => {
		useAgentDirWithOneAgent();
		process.env.PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN = "1";
		const host = new SubagentsExtensionHost();
		subagentsExtension(host.api);

		const tool = host.tools.get("subagent");
		assert.ok(tool);
		assert.ok(tool.promptSnippet);
		assert.match(
			tool.promptSnippet,
			/You may continue with non-overlapping work after launching a tool_return=later_message subagent; leave the delegated work to the subagent/,
		);
		assert.match(tool.promptSnippet, /Do not redo delegated work/);
		assert.doesNotMatch(tool.promptSnippet, /runtime may stop after this tool batch/);

		await host.shutdownSession(extensionContext());
	});

	void it("tells a one-shot pi -p parent without the durable turn that every launch waits and returns the report inline", async () => {
		useAgentDirWithOneAgent();
		const originalArgv = process.argv;
		process.argv = ["node", "pi", "-p", "@task.md"];
		process.env.PI_SUBAGENT_DISABLE_DURABLE_TURN = "1";
		const host = new SubagentsExtensionHost();

		try {
			subagentsExtension(host.api);
		} finally {
			process.argv = originalArgv;
		}

		const tool = host.tools.get("subagent");
		assert.ok(tool);
		assert.ok(tool.promptSnippet);
		assert.match(
			tool.promptSnippet,
			/every launch waits for the subagent and returns its report as the tool result\. Read the report and continue; do not redo delegated work/,
		);
		assert.doesNotMatch(tool.promptSnippet, /later_message|later report|steer message/);

		await host.shutdownSession(extensionContext());
	});
});
