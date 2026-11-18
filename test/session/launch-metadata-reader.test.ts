import { join } from "node:path";
import { describe, it } from "node:test";
import {
	assertStoredPolicyValid,
	readSubagentLaunchMetadata,
	readSubagentLaunchMetadataEntries,
} from "../../src/session/launch-metadata-reader.ts";
import type { JsonObject, JsonValue } from "../../src/session/session-json.ts";
import {
	type PersistedSubagentLaunchMetadata,
	writeSubagentLaunchMetadataEntry,
} from "../../src/session/session-files.ts";
import { assert, createTestDir, rmSync, SESSION_HEADER, writeFileSync } from "../support/index.ts";
import { resolveResumeLaunchMetadataForTest } from "../support/project.ts";

const LAUNCH_METADATA_CUSTOM_TYPE = "pi-subagents_launch_metadata";

function launchEntry(id: string, data: JsonValue) {
	return { type: "custom", customType: LAUNCH_METADATA_CUSTOM_TYPE, id, parentId: null, data };
}

function baseData(overrides: JsonObject = {}) {
	return { version: 1, mode: "background", name: "child", denyTools: ["bash"], ...overrides };
}

function writeSessionLines(dir: string, entries: JsonObject[]): string {
	const file = join(dir, "child.jsonl");
	writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);

	return file;
}

/** Every optional field set, so a field the reader forgets shows up as a round-trip difference. */
function fullMetadata(cwd: string): PersistedSubagentLaunchMetadata {
	return {
		version: 1,
		timestamp: "2026-06-01T00:00:00.000Z",
		name: "full",
		title: "Full title",
		sessionTitle: "[scout] Full title",
		agent: "scout",
		mode: "interactive",
		sessionMode: "lineage-only",
		autoExit: false,
		parentClosePolicy: "continue",
		blocking: true,
		async: false,
		model: "provider/model",
		thinking: "high",
		modelRef: "provider/model:high",
		definitionModel: "provider/definition",
		definitionThinking: "low",
		allowedModels: "provider/*",
		allowModelOverride: false,
		modelSource: "resume-override",
		requestedModelOverride: "provider/requested",
		requestedThinkingOverride: "medium",
		ignoredModelOverride: "provider/ignored",
		ignoredThinkingOverride: "minimal",
		tools: "read,bash",
		skills: "alpha",
		injectSkills: "beta",
		denyTools: ["write", "edit"],
		spawnableAgents: ["worker"],
		spawnBudget: 3,
		extensions: ["ext-a"],
		noContextFiles: true,
		inheritAppendSystem: true,
		noSession: true,
		trustProject: true,
		agentConfigDir: cwd,
		cwd,
		systemPromptMode: "replace",
		systemPrompt: "be brief",
		boundarySystemPrompt: true,
		taskExpansion: "shell",
		timeout: 120,
		idleTimeout: 30,
		timeoutWarnThreshold: "80%",
		onTimeout: "block-resume",
		contextWarnThreshold: "70%",
		contextWarnStep: "10%",
		reportContextUsage: true,
		herdrPlacementPolicy: "same-tab",
		flags: "--x",
		env: "A=1",
		denyEnv: "SECRET_*",
		worktree: sampleWorktree(),
		verifierRun: { runId: "vf-20261024-000000-0123abcd", index: 2 },
		messageTo: "parent, siblings:worker, -root",
		messageFrom: "none",
	};
}

function sampleWorktree() {
	return {
		childId: "0123456789ab",
		recordsFolder: "/repo/.git/pi-subagents/0123456789ab",
		worktreePath: "/agent/worktrees/repo-0123/0123456789ab",
		branch: "pi-subagents/scout/0123456789ab",
		snapshotCommit: "a".repeat(40),
		parentRoot: "/repo",
		relativeCwd: "",
		commonDir: "/repo/.git",
		root: "/agent/worktrees",
		repositoryRoot: "/repo",
	};
}

void describe("launch metadata reader", () => {
	void it("round-trips every persisted field a launch writes", () => {
		const dir = createTestDir();

		try {
			const file = join(dir, "child.jsonl");
			writeFileSync(file, `${JSON.stringify(SESSION_HEADER)}\n`);
			const metadata = fullMetadata(dir);
			writeSubagentLaunchMetadataEntry(file, metadata);

			assert.deepEqual(readSubagentLaunchMetadata(file), metadata);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("reads a record written before child worktrees without a worktree and without refusing it", () => {
		const dir = createTestDir();

		try {
			const file = writeSessionLines(dir, [launchEntry("a", baseData({ agent: "scout", cwd: dir }))]);
			const metadata = readSubagentLaunchMetadata(file);

			assert.equal(metadata?.worktree, undefined);
			assert.equal(metadata?.invalidPolicyFields, undefined);
			assert.doesNotThrow(() => assertStoredPolicyValid(metadata));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	// ADR 0006: the rules a child launched with persist for resume; a rule the child could not read would leave its reach unknown.
	void it("refuses a message rule that does not parse instead of resuming with the default", () => {
		const dir = createTestDir();

		try {
			const file = writeSessionLines(dir, [
				launchEntry("a", baseData({ messageTo: "parent,,children", messageFrom: 7 })),
			]);

			const metadata = readSubagentLaunchMetadata(file);

			assert.equal(metadata?.messageTo, undefined);
			assert.deepEqual(metadata?.invalidPolicyFields, ["messageTo", "messageFrom"]);
			assert.throws(() => assertStoredPolicyValid(metadata), /invalid messageTo, messageFrom policy field/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("refuses a worktree record that misses a field instead of resuming outside the worktree", () => {
		const dir = createTestDir();

		try {
			const { repositoryRoot: _missing, ...partial } = sampleWorktree();
			const file = writeSessionLines(dir, [launchEntry("a", baseData({ worktree: partial }))]);
			const metadata = readSubagentLaunchMetadata(file);

			assert.equal(metadata?.worktree, undefined);
			assert.throws(() => assertStoredPolicyValid(metadata), /invalid worktree policy field/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("selects records by version and mode alone and keeps file order", () => {
		const dir = createTestDir();

		try {
			const file = writeSessionLines(dir, [
				SESSION_HEADER,
				launchEntry("a", baseData({ name: "first" })),
				launchEntry("b", { mode: "background", name: "no-version" }),
				launchEntry("c", baseData({ mode: "sideways" })),
				launchEntry("d", [baseData()]),
				launchEntry("e", null),
				{ type: "custom", customType: "other", id: "f", data: baseData({ name: "other-type" }) },
				launchEntry("g", baseData({ name: "last", mode: "interactive" })),
			]);

			assert.deepEqual(
				readSubagentLaunchMetadataEntries(file).map((entry) => entry.name),
				["first", "last"],
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("keeps the first record's zero grant when an unrelated optional field is malformed and a later record is wider", () => {
		const dir = createTestDir();

		try {
			const file = writeSessionLines(dir, [
				SESSION_HEADER,
				launchEntry("a", baseData({ title: 42, spawnBudget: 0, spawnableAgents: [], denyTools: ["bash"] })),
				launchEntry("b", baseData({ spawnBudget: 5, spawnableAgents: true, denyTools: [] })),
			]);

			const first = readSubagentLaunchMetadata(file);

			assert.equal(first?.spawnBudget, 0);
			assert.deepEqual(first?.spawnableAgents, []);
			assert.deepEqual(first?.denyTools, ["bash"]);
			assert.equal(readSubagentLaunchMetadataEntries(file).length, 2);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("fails closed inside the first record when its grants are invalid and never promotes a later grant", () => {
		const dir = createTestDir();

		try {
			const file = writeSessionLines(dir, [
				SESSION_HEADER,
				launchEntry("a", baseData({ spawnBudget: "5", spawnableAgents: "all" })),
				launchEntry("b", baseData({ spawnBudget: 9, spawnableAgents: true })),
			]);

			const first = readSubagentLaunchMetadata(file);

			// An omitted grant reads as the restrictive default: zero budget, no spawnable agents.
			assert.ok(first);
			assert.equal(first?.spawnBudget, undefined);
			assert.equal(first?.spawnableAgents, undefined);
			assert.equal(Object.hasOwn(first, "spawnableAgents"), false);
			assert.equal(first?.name, "child");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("narrows a spawnable list to its string names and keeps an unlimited budget as null", () => {
		const dir = createTestDir();

		try {
			const file = writeSessionLines(dir, [
				launchEntry("a", baseData({ spawnableAgents: ["worker", 7, null, "scout"], spawnBudget: null })),
			]);

			const metadata = readSubagentLaunchMetadata(file);

			assert.deepEqual(metadata?.spawnableAgents, ["worker", "scout"]);
			assert.equal(metadata?.spawnBudget, null);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("decodes an unlimited spawn grant as true, not as a dropped field", () => {
		const dir = createTestDir();

		try {
			const file = writeSessionLines(dir, [launchEntry("a", baseData({ spawnableAgents: true, spawnBudget: 5 }))]);
			const metadata = readSubagentLaunchMetadata(file);

			assert.equal(metadata?.spawnableAgents, true, "the unlimited grant must survive the read");
			assert.equal(metadata?.spawnBudget, 5);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("drops each malformed field independently without coercing it", () => {
		const dir = createTestDir();

		try {
			const file = writeSessionLines(dir, [
				launchEntry(
					"a",
					baseData({
						title: 42,
						async: "true",
						autoExit: 1,
						timeout: "30",
						idleTimeout: 45,
						sessionMode: "sideways",
						parentClosePolicy: "continue",
						herdrPlacementPolicy: "diagonal",
						extensions: "ext-a",
						agent: "scout",
					}),
				),
			]);

			const metadata = readSubagentLaunchMetadata(file);

			assert.equal(metadata?.title, undefined);
			assert.equal(metadata?.async, undefined);
			assert.equal(metadata?.autoExit, undefined);
			assert.equal(metadata?.timeout, undefined);
			assert.equal(metadata?.idleTimeout, 45);
			assert.equal(metadata?.sessionMode, undefined);
			assert.equal(metadata?.parentClosePolicy, "continue");
			assert.equal(metadata?.herdrPlacementPolicy, undefined);
			assert.equal(metadata?.extensions, undefined);
			assert.equal(metadata?.agent, "scout");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("returns nothing for a missing or syntactically broken session file", () => {
		const dir = createTestDir();

		try {
			const broken = join(dir, "broken.jsonl");
			writeFileSync(broken, `${JSON.stringify(launchEntry("a", baseData()))}\nnot-json\n`);

			assert.deepEqual(readSubagentLaunchMetadataEntries(broken), []);
			assert.equal(readSubagentLaunchMetadata(join(dir, "missing.jsonl")), undefined);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("returns nothing when the session path cannot be read at all", () => {
		const dir = createTestDir();

		try {
			assert.deepEqual(readSubagentLaunchMetadataEntries(dir), []);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("drops each malformed descriptive scalar while keeping its siblings", () => {
		const dir = createTestDir();

		try {
			const malformedDescriptiveFields: readonly {
				field: keyof PersistedSubagentLaunchMetadata;
				value: JsonValue;
			}[] = [
				{ field: "timestamp", value: 42 },
				{ field: "name", value: 42 },
				{ field: "title", value: 42 },
				{ field: "sessionTitle", value: 42 },
				{ field: "requestedModelOverride", value: 42 },
				{ field: "requestedThinkingOverride", value: 42 },
				{ field: "ignoredModelOverride", value: 42 },
				{ field: "ignoredThinkingOverride", value: 42 },
				{ field: "injectSkills", value: 42 },
				{ field: "autoExit", value: "yes" },
				{ field: "blocking", value: "yes" },
				{ field: "async", value: "true" },
				{ field: "inheritAppendSystem", value: "yes" },
				{ field: "noSession", value: 1 },
				{ field: "trustProject", value: 1 },
				{ field: "reportContextUsage", value: "yes" },
			];

			for (const { field, value } of malformedDescriptiveFields) {
				const file = writeSessionLines(dir, [launchEntry("a", baseData({ [field]: value, agent: "scout" }))]);
				const metadata = readSubagentLaunchMetadata(file);

				assert.equal(metadata?.[field], undefined, `${field} should be dropped`);
				assert.equal(metadata?.agent, "scout", `${field} should not block siblings`);
				assert.deepEqual(metadata?.invalidPolicyFields, undefined, `${field} is not a policy field`);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("marks every malformed policy field and keeps its siblings decodable", () => {
		const dir = createTestDir();

		try {
			const malformedPolicyFields: readonly {
				field: keyof PersistedSubagentLaunchMetadata;
				value: JsonValue;
			}[] = [
				{ field: "agent", value: 7 },
				{ field: "model", value: [] },
				{ field: "thinking", value: true },
				{ field: "modelRef", value: 9 },
				{ field: "definitionModel", value: {} },
				{ field: "definitionThinking", value: 0 },
				{ field: "allowedModels", value: 1 },
				{ field: "tools", value: {} },
				{ field: "skills", value: 3 },
				{ field: "agentConfigDir", value: [] },
				{ field: "cwd", value: 0 },
				{ field: "systemPrompt", value: [] },
				{ field: "timeoutWarnThreshold", value: [] },
				{ field: "contextWarnThreshold", value: 1 },
				{ field: "contextWarnStep", value: false },
				{ field: "flags", value: {} },
				{ field: "env", value: [] },
				{ field: "denyEnv", value: 4 },
				{ field: "allowModelOverride", value: "yes" },
				{ field: "noContextFiles", value: 1 },
				{ field: "boundarySystemPrompt", value: null },
				{ field: "timeout", value: "120" },
				{ field: "idleTimeout", value: false },
				{ field: "denyTools", value: "bash" },
				{ field: "extensions", value: "ext-a" },
				{ field: "systemPromptMode", value: "sideways" },
				{ field: "onTimeout", value: "ignore" },
				{ field: "worktree", value: "/agent/worktrees/repo-0123/0123456789ab" },
				{ field: "worktree", value: { ...sampleWorktree(), branch: 7 } },
				{ field: "worktree", value: { ...sampleWorktree(), worktreePath: "" } },
				// The attempt marker refuses the resume, so a damaged one must refuse it too.
				{ field: "verifierRun", value: "vf-20261024-000000-0123abcd" },
				{ field: "verifierRun", value: { runId: "", index: 1 } },
				{ field: "verifierRun", value: { runId: "vf-20261024-000000-0123abcd", index: 0 } },
				{ field: "verifierRun", value: { runId: "vf-20261024-000000-0123abcd", index: 1.5 } },
				{ field: "verifierRun", value: { runId: "vf-20261024-000000-0123abcd" } },
			];

			for (const { field, value } of malformedPolicyFields) {
				const file = writeSessionLines(dir, [
					launchEntry("a", baseData(field === "agent" ? { [field]: value } : { [field]: value, agent: "scout" })),
				]);

				const metadata = readSubagentLaunchMetadata(file);

				if (field !== "agent") assert.equal(metadata?.agent, "scout", `${field} should not block siblings`);
				assert.deepEqual(metadata?.invalidPolicyFields, [field], `${field} should be marked invalid`);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("accepts each enum literal and drops malformed enum values per its own contract", () => {
		const dir = createTestDir();

		try {
			const enumLiterals: readonly {
				field: keyof PersistedSubagentLaunchMetadata;
				values: JsonValue[];
			}[] = [
				{ field: "sessionMode", values: ["standalone", "lineage-only", "fork"] },
				{ field: "parentClosePolicy", values: ["terminate", "continue"] },
				{ field: "modelSource", values: ["parent", "agent", "launch-override", "resume-override"] },
				{ field: "systemPromptMode", values: ["append", "replace"] },
				{ field: "taskExpansion", values: ["shell"] },
				{ field: "onTimeout", values: ["report", "block-resume"] },
				{ field: "herdrPlacementPolicy", values: ["auto", "tab", "same-tab"] },
			];

			for (const { field, values } of enumLiterals) {
				for (const value of values) {
					const file = writeSessionLines(dir, [launchEntry("a", baseData({ [field]: value }))]);

					assert.equal(
						readSubagentLaunchMetadata(file)?.[field],
						value,
						`${field}=${JSON.stringify(value)} should decode`,
					);
				}
			}

			// Bookkeeping enums drop a malformed value silently; policy enums mark the record.
			const dropped = writeSessionLines(dir, [
				launchEntry(
					"a",
					baseData({
						sessionMode: "diagonal",
						parentClosePolicy: "maybe",
						modelSource: "nowhere",
						taskExpansion: "inline",
						herdrPlacementPolicy: "diagonal",
						systemPromptMode: "sideways",
						onTimeout: "ignore",
					}),
				),
			]);

			const droppedMetadata = readSubagentLaunchMetadata(dropped);

			assert.equal(droppedMetadata?.sessionMode, undefined);
			assert.equal(droppedMetadata?.parentClosePolicy, undefined);
			assert.equal(droppedMetadata?.modelSource, undefined);
			assert.equal(droppedMetadata?.taskExpansion, undefined);
			assert.equal(droppedMetadata?.herdrPlacementPolicy, undefined);
			assert.deepEqual(droppedMetadata?.invalidPolicyFields, ["systemPromptMode", "onTimeout"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	// Placement values are exactly auto, tab and same-tab: a session stored before the change keeps no old value.
	void it("drops a stored placement policy of a removed value, such as right-stack", () => {
		const dir = createTestDir();

		try {
			for (const value of ["right", "down", "right-stack", "down-stack"]) {
				const file = writeSessionLines(dir, [launchEntry("a", baseData({ herdrPlacementPolicy: value }))]);
				const metadata = readSubagentLaunchMetadata(file);

				// The record itself still decodes; only the old value is dropped.
				assert.ok(metadata, value);
				assert.equal(metadata.herdrPlacementPolicy, undefined, value);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

void describe("resume metadata inferred from historical records", () => {
	void it("finds a nested record inside arrays and objects that names this session", () => {
		const dir = createTestDir();

		try {
			const file = join(dir, "child.jsonl");

			writeFileSync(
				file,
				`${[
					SESSION_HEADER,
					{
						type: "custom_message",
						id: "m1",
						details: {
							results: [
								{ sessionFile: join(dir, "other.jsonl"), mode: "interactive", agent: "wrong" },
								[{ sessionFile: file, mode: "background", agent: "scout", name: "n", autoExit: true, async: false }],
							],
						},
					},
				]
					.map((entry) => JSON.stringify(entry))
					.join("\n")}\n`,
			);

			assert.deepEqual(resolveResumeLaunchMetadataForTest(file), {
				mode: "background",
				modeSource: "metadata",
				agent: "scout",
				name: "n",
				autoExit: true,
				parentClosePolicy: undefined,
				blocking: undefined,
				async: false,
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("falls back to the explicit mode when no metadata can be found", () => {
		const dir = createTestDir();

		try {
			const file = writeSessionLines(dir, [SESSION_HEADER]);

			assert.deepEqual(resolveResumeLaunchMetadataForTest(file, "background"), {
				mode: "background",
				modeSource: "explicit",
			});
			assert.deepEqual(resolveResumeLaunchMetadataForTest(file), { mode: "interactive", modeSource: "fallback" });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void describe("assertStoredPolicyValid", () => {
		void it("refuses to launch when the stored policy has invalid fields", () => {
			assert.throws(
				() => assertStoredPolicyValid({ version: 1, mode: "background", invalidPolicyFields: ["tools", "onTimeout"] }),
				/invalid tools, onTimeout policy field/,
			);
		});

		void it("accepts records without invalid policy fields, including absence", () => {
			assert.doesNotThrow(() => assertStoredPolicyValid(undefined));
			assert.doesNotThrow(() => assertStoredPolicyValid({ version: 1, mode: "interactive" }));
		});
	});
});
