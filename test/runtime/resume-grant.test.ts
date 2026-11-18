import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { resumeSubagentSession } from "../../src/runtime/resume-service.ts";
import { isolateAmbientSpawnGrant } from "../support/ambient-spawn-grant.ts";
import type { RunningSubagent } from "../../src/types.ts";
import type { JsonObject, JsonValue } from "../../src/session/session-json.ts";
import { buildResumeSpawnEnv, narrowSpawnBudget } from "../../src/spawn/policy.ts";
import {
	writeSubagentLaunchMetadataEntry,
	type PersistedSubagentLaunchMetadata,
} from "../../src/session/session-files.ts";
import {
	readSubagentLaunchMetadata,
	readSubagentLaunchMetadataEntries,
} from "../../src/session/launch-metadata-reader.ts";
// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "../support/index.ts";
import { getPersistedSessionParityArgsForTest } from "../support/project.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

function createSessionFile(): string {
	const directory = mkdtempSync(join(tmpdir(), "pi-subagents-resume-grant-"));
	temporaryDirectories.push(directory);
	const sessionFile = join(directory, "child.jsonl");
	writeFileSync(
		sessionFile,
		`${JSON.stringify({
			type: "session",
			version: 3,
			id: "session-id",
			timestamp: "2026-08-07T00:00:00.000Z",
			cwd: directory,
		})}\n`,
	);

	return sessionFile;
}

function launchMetadata(sessionFile: string, spawnBudget: number | null | undefined): PersistedSubagentLaunchMetadata {
	const cwd = dirname(sessionFile);

	const metadata: PersistedSubagentLaunchMetadata = {
		version: 1,
		timestamp: new Date().toISOString(),
		name: "worker-child",
		agent: "worker",
		mode: "background",
		sessionMode: "lineage-only",
		parentClosePolicy: "terminate",
		async: true,
		denyTools: [],
		noContextFiles: false,
		noSession: false,
		agentConfigDir: cwd,
		cwd,
		boundarySystemPrompt: false,
		spawnableAgents: ["grandchild"],
	};

	if (spawnBudget !== undefined) metadata.spawnBudget = spawnBudget;

	return metadata;
}

void describe("resume spawn grant", () => {
	void it("uses the first valid launch metadata entry for spawn authority", () => {
		const sessionFile = createSessionFile();
		writeSubagentLaunchMetadataEntry(sessionFile, launchMetadata(sessionFile, 0));
		writeSubagentLaunchMetadataEntry(sessionFile, launchMetadata(sessionFile, 5));

		assert.equal(readSubagentLaunchMetadata(sessionFile)?.spawnBudget, 0);
	});

	void it("narrows persisted spawn budgets against the current caller grant", () => {
		assert.equal(narrowSpawnBudget({ spawnBudget: 1 }, 1, null), 0);
		assert.equal(narrowSpawnBudget({ spawnBudget: 2 }, null, null), 2);
		assert.equal(narrowSpawnBudget({}, null, null), 0);
		assert.equal(narrowSpawnBudget({ spawnBudget: 5 }, null, 3), 3);
	});

	void it("serializes a fail-closed resume grant without inheriting spawn state", () => {
		assert.deepEqual(buildResumeSpawnEnv({ spawnableAgents: [] }, 0, null), {
			PI_SUBAGENT_SPAWN_BUDGET: "0",
			PI_SUBAGENT_SPAWNABLE: "",
			PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE: "",
			denyToolsToAdd: ["subagent", "subagent_resume", "subagent_kill"],
		});
		assert.deepEqual(buildResumeSpawnEnv({ spawnableAgents: true }, 2, 3), {
			PI_SUBAGENT_SPAWN_BUDGET: "2",
			PI_SUBAGENT_SPAWNABLE: "true",
			PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE: "3",
			denyToolsToAdd: [],
		});
	});

	void it("keeps the resume deny list and the resumed tools allowlist in agreement", async () => {
		const narrowedGranted = narrowSpawnBudget({ spawnBudget: 2 }, null, null);
		const narrowedExhausted = narrowSpawnBudget({ spawnBudget: 1 }, 1, null);

		const metadata = {
			version: 1 as const,
			timestamp: "2026-05-08T00:00:00.000Z",
			name: "resumed-child",
			mode: "background" as const,
			sessionMode: "lineage-only" as const,
			parentClosePolicy: "terminate" as const,
			async: true,
			trustProject: false,
			tools: "exec_command",
			denyTools: [],
			noContextFiles: false,
			noSession: false,
			agentConfigDir: "/tmp",
			cwd: "/tmp",
			boundarySystemPrompt: false,
		};

		assert.equal(narrowedGranted > 0, true);
		assert.deepEqual(buildResumeSpawnEnv({ spawnableAgents: true }, narrowedGranted, null).denyToolsToAdd, []);
		assert.deepEqual(await getPersistedSessionParityArgsForTest(metadata, "background", narrowedGranted > 0), [
			"--tools",
			"exec_command,subagent_done,subagent_message,subagent_wait_answer,subagent,subagent_resume,subagent_kill,subagent_status,background_command",
			"--no-approve",
		]);

		assert.equal(narrowedExhausted > 0, false);
		assert.deepEqual(buildResumeSpawnEnv({ spawnableAgents: true }, narrowedExhausted, null).denyToolsToAdd, [
			"subagent",
			"subagent_resume",
			"subagent_kill",
		]);
		assert.deepEqual(await getPersistedSessionParityArgsForTest(metadata, "background", narrowedExhausted > 0), [
			"--tools",
			"exec_command,subagent_done,subagent_message,subagent_wait_answer",
			"--no-approve",
		]);
	});
});

isolateAmbientSpawnGrant();

/**
 * Execution-policy fields resume turns into launch arguments, env, budgets or
 * agent/model selection, each with present values of the wrong type. Before
 * stage4 resume threw on most of these or kept the restriction (a truthy
 * `noContextFiles`, `boundarySystemPrompt`); a decoder that drops them would
 * launch with the broader default instead.
 */
const MALFORMED_POLICY_FIELDS = {
	tools: [["read"], 5, null],
	denyTools: [{ "0": "bash", length: 1 }, true, 42, "bash", ["bash", 7]],
	skills: [["none"], 42],
	extensions: ["ext-a", { "0": "ext-a", length: 1 }, ["ext-a", 1]],
	noContextFiles: ["true", "false", 1],
	allowModelOverride: ["false", 0],
	allowedModels: [["provider/model"], 5],
	agent: [7, ["scout"]],
	model: [5],
	thinking: [5],
	modelRef: [5],
	definitionModel: [5],
	definitionThinking: [5],
	agentConfigDir: [5],
	cwd: [5, ["/tmp"]],
	systemPromptMode: ["prepend", 1],
	systemPrompt: [5],
	boundarySystemPrompt: ["false", 1],
	timeout: ["30", true],
	idleTimeout: ["30", [30]],
	timeoutWarnThreshold: [5],
	onTimeout: ["block", true],
	contextWarnThreshold: [5],
	contextWarnStep: [5],
	flags: [["--x"]],
	env: [{ A: "1" }],
	denyEnv: [["SECRET"]],
} satisfies Record<string, JsonValue[]>;

const MALFORMED_POLICY_CASES = Object.entries<JsonValue[]>(MALFORMED_POLICY_FIELDS).flatMap(([field, values]) =>
	values.map((value) => ({ field, label: `${field}=${JSON.stringify(value)}`, fields: { [field]: value } })),
);

interface ResumeFixture {
	sessionFile: string;
	launchLog: string;
}

function metadataLine(id: string, data: JsonObject): string {
	return JSON.stringify({ type: "custom", customType: "pi-subagents_launch_metadata", id, data });
}

/** A session whose child command records every launch, so a refused resume leaves no trace. */
function createResumeFixture(records: JsonObject[]): ResumeFixture {
	const directory = mkdtempSync(join(tmpdir(), "pi-subagents-resume-restrictions-"));
	temporaryDirectories.push(directory);
	const launchLog = join(directory, "launched.log");
	const command = join(directory, "capture-pi");
	writeFileSync(command, `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > '${launchLog}'\n`);
	chmodSync(command, 0o755);
	process.env.PI_SUBAGENT_PI_COMMAND = command;
	const sessionFile = join(directory, "child.jsonl");

	const base: JsonObject = {
		version: 1,
		timestamp: "2026-10-04T19:00:00.000Z",
		name: "child",
		mode: "background",
		sessionMode: "lineage-only",
		parentClosePolicy: "terminate",
		async: true,
		spawnBudget: 0,
		spawnableAgents: [],
		noContextFiles: false,
		noSession: false,
		agentConfigDir: directory,
		cwd: directory,
		boundarySystemPrompt: false,
	};

	const header = JSON.stringify({ type: "session", version: 3, id: "h", timestamp: base.timestamp, cwd: directory });
	writeFileSync(
		sessionFile,
		`${[header, ...records.map((record, index) => metadataLine(`m${index}`, { ...base, ...record }))].join("\n")}\n`,
	);

	return { sessionFile, launchLog };
}

const WIDER_LATER_RECORD: JsonObject = { denyTools: [], spawnBudget: 9, spawnableAgents: true };

const RESUME_RUNTIME = {
	isMuxAvailable: () => true,
	getShellReadyDelayMs: () => 0,
	watchBackgroundSubagent: async () => ({ name: "", task: "", summary: "", exitCode: 0, elapsed: 0 }),
	watchSubagent: async () => ({ name: "", task: "", summary: "", exitCode: 0, elapsed: 0 }),
	getWatcherSignal: (_running: RunningSubagent, controller: AbortController) => controller.signal,
	startWidgetRefresh: () => {},
	getContextWindow: () => undefined,
	runningSubagents: new Map(),
};

async function waitForLaunch(log: string, attemptsLeft = 50): Promise<boolean> {
	if (existsSync(log) && readFileSync(log, "utf8").length > 0) return true;

	if (attemptsLeft === 0) return false;
	await new Promise((resolve) => setTimeout(resolve, 10));

	return waitForLaunch(log, attemptsLeft - 1);
}

const EXIT_SIDECAR_TEXT = JSON.stringify({ type: "done", outputTokens: 3 });

const TIMEOUT_SIDECAR_TEXT = JSON.stringify({ kind: "timeout", blocksResume: false, budget: { timeoutSeconds: 60 } });

/** Everything a refused resume must leave byte-identical: the session and both sidecars. */
function snapshotFiles(sessionFile: string): string[] {
	return [sessionFile, `${sessionFile}.exit`, `${sessionFile}.timeout`].map((file) =>
		existsSync(file) ? readFileSync(file, "utf8") : "<absent>",
	);
}

function addSidecars(sessionFile: string): void {
	writeFileSync(`${sessionFile}.exit`, EXIT_SIDECAR_TEXT);
	writeFileSync(`${sessionFile}.timeout`, TIMEOUT_SIDECAR_TEXT);
}

async function assertRefusedBeforeLaunch(fixture: ResumeFixture): Promise<void> {
	addSidecars(fixture.sessionFile);
	const before = snapshotFiles(fixture.sessionFile);

	await assert.rejects(
		resumeSubagentSession({ sessionFile: fixture.sessionFile, task: "go" }, RESUME_RUNTIME),
		/invalid .* policy field/,
	);
	assert.equal(await waitForLaunch(fixture.launchLog, 3), false, "the child command must not run");
	assert.deepEqual(snapshotFiles(fixture.sessionFile), before, "a refused resume must not touch session or sidecars");
}

void describe("resume refuses an undecodable stored execution policy", () => {
	const originalCommand = process.env.PI_SUBAGENT_PI_COMMAND;

	afterEach(() => {
		if (originalCommand === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
		else process.env.PI_SUBAGENT_PI_COMMAND = originalCommand;
	});

	for (const { label, fields } of MALFORMED_POLICY_CASES) {
		void it(`rejects before launch: first record ${label}, later record wider`, async () => {
			await assertRefusedBeforeLaunch(createResumeFixture([fields, WIDER_LATER_RECORD]));
		});

		void it(`rejects before launch: valid first record, later record ${label}`, async () => {
			await assertRefusedBeforeLaunch(createResumeFixture([{ denyTools: ["bash"] }, fields]));
		});
	}

	for (const { field, label, fields } of MALFORMED_POLICY_CASES) {
		void it(`keeps the malformed first record and its zero grant ahead of a wider later record: ${label}`, () => {
			const { sessionFile } = createResumeFixture([fields, WIDER_LATER_RECORD]);
			const entries = readSubagentLaunchMetadataEntries(sessionFile);

			assert.equal(entries.length, 2);
			assert.equal(entries[0]?.spawnBudget, 0);
			assert.deepEqual(entries[0]?.invalidPolicyFields, [field]);
			assert.equal(entries[1]?.invalidPolicyFields, undefined);
		});
	}

	void it("throws from the launch-argument builder for a stored record it cannot trust", async () => {
		const { sessionFile } = createResumeFixture([{ skills: ["none"] }]);
		const metadata = readSubagentLaunchMetadata(sessionFile);

		assert.deepEqual(metadata?.invalidPolicyFields, ["skills"]);
		await assert.rejects(
			getPersistedSessionParityArgsForTest(metadata, "background", false),
			/invalid skills policy field/,
		);
	});
});

void describe("resume keeps accepting records that are legacy or only partly malformed", () => {
	const originalCommand = process.env.PI_SUBAGENT_PI_COMMAND;

	afterEach(() => {
		if (originalCommand === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
		else process.env.PI_SUBAGENT_PI_COMMAND = originalCommand;
	});

	void it("resumes a legacy record that has none of the optional policy fields", async () => {
		const { sessionFile, launchLog } = createResumeFixture([{}]);

		await resumeSubagentSession({ sessionFile, task: "go" }, RESUME_RUNTIME);
		assert.equal(await waitForLaunch(launchLog), true);
		assert.equal(readSubagentLaunchMetadata(sessionFile)?.invalidPolicyFields, undefined);
	});

	void it("resumes with valid false values and an explicit empty restriction list", async () => {
		const { sessionFile, launchLog } = createResumeFixture([
			{ noContextFiles: false, allowModelOverride: false, boundarySystemPrompt: false, denyTools: [], extensions: [] },
		]);

		await resumeSubagentSession({ sessionFile, task: "go" }, RESUME_RUNTIME);
		assert.equal(await waitForLaunch(launchLog), true);
	});

	void it("drops malformed descriptive fields and still resumes with the first record's grants", async () => {
		const { sessionFile, launchLog } = createResumeFixture([
			{
				title: 42,
				sessionTitle: [],
				async: "yes",
				autoExit: 1,
				sessionMode: "sideways",
				parentClosePolicy: "never",
				trustProject: "yes",
				inheritAppendSystem: "true",
				taskExpansion: 5,
				requestedModelOverride: 3,
				herdrPlacementPolicy: "diagonal",
				reportContextUsage: "no",
			},
			WIDER_LATER_RECORD,
		]);

		const first = readSubagentLaunchMetadataEntries(sessionFile)[0];

		assert.equal(first?.invalidPolicyFields, undefined);
		assert.equal(first?.spawnBudget, 0);
		assert.equal(first?.title, undefined);
		assert.equal(first?.trustProject, undefined);
		await resumeSubagentSession({ sessionFile, task: "go" }, RESUME_RUNTIME);
		assert.equal(await waitForLaunch(launchLog), true);
		// The command line carries the restrictive defaults for the dropped flags.
		assert.match(readFileSync(launchLog, "utf8"), /--no-approve/);
	});
});

void describe("resume of a child that never reads its task", () => {
	const originalCommand = process.env.PI_SUBAGENT_PI_COMMAND;

	afterEach(() => {
		if (originalCommand === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
		else process.env.PI_SUBAGENT_PI_COMMAND = originalCommand;
	});

	// Regression: the fixture command exits without reading stdin. A task larger than a pipe buffer then always
	// breaks the pipe, and the unhandled stream error ended the parent process.
	void it("survives the broken pipe when the child exits before it reads a task larger than a pipe buffer", async () => {
		const { sessionFile, launchLog } = createResumeFixture([{}]);
		const runningSubagents = new Map<string, RunningSubagent>();

		await resumeSubagentSession(
			{ sessionFile, task: "x".repeat(1024 * 1024) },
			{ ...RESUME_RUNTIME, runningSubagents },
		);

		const [running] = runningSubagents.values();
		const stdin = running?.childProcess?.stdin;

		assert.ok(stdin, "the resumed background child takes its task on stdin");
		await new Promise<void>((resolve) => stdin.on("close", () => resolve()));
		assert.equal(await waitForLaunch(launchLog), true);
	});
});
