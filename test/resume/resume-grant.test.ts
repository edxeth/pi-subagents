import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { resumeSubagentSession } from "../../src/resume/resume-service.ts";
import { isolateAmbientSpawnGrant } from "../support/ambient-spawn-grant.ts";
import type { RunningSubagent } from "../../src/types.ts";
import type { JsonObject, JsonValue } from "../../src/session/session-json.ts";
import type { SpawnGrant } from "../../src/launch-contract/child-launch-env.ts";
import { buildResumeEnvVars } from "../../src/resume/resume-env.ts";
import { narrowSpawnGrant } from "../../src/resume/resume-spawn-grant.ts";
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
import { getPersistedSessionParityArgs } from "../../src/launch/prep.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

function createSessionFile() {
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

function launchMetadata(sessionFile: string, spawnBudget: number | null | undefined) {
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

function limits(callerBudget: number | null, envDepthCeiling: number | null = null) {
	return { callerBudget, envDepthCeiling };
}

function toolsDeniedUnder(spawnGrant: SpawnGrant) {
	const { PI_DENY_TOOLS: denied } = buildResumeEnvVars({
		sessionFile: "/s/child.jsonl",
		name: "child",
		invocationMetadata: undefined,
		launchMetadata: undefined,
		savedExtensions: undefined,
		spawnGrant,
		previousTimeout: null,
		resumedAgent: "worker",
		resumedAutoExit: false,
		parentSessionFile: undefined,
	}).envVars;

	return denied;
}

void describe("resume spawn grant", () => {
	void it("uses the first valid launch metadata entry for spawn authority", () => {
		const sessionFile = createSessionFile();
		writeSubagentLaunchMetadataEntry(sessionFile, launchMetadata(sessionFile, 0));
		writeSubagentLaunchMetadataEntry(sessionFile, launchMetadata(sessionFile, 5));

		assert.equal(readSubagentLaunchMetadata(sessionFile)?.spawnBudget, 0);
	});

	void it("narrows persisted spawn budgets against the current caller grant", () => {
		assert.equal(narrowSpawnGrant({ spawnBudget: 1 }, limits(1), null).budget, 0);
		assert.equal(narrowSpawnGrant({ spawnBudget: 2 }, limits(null), null).budget, 2);
		assert.equal(narrowSpawnGrant({}, limits(null), null).budget, 0);
		assert.equal(narrowSpawnGrant({ spawnBudget: 5 }, limits(null, 3), null).budget, 3);
	});

	void it("serializes a fail-closed resume grant without inheriting spawn state", () => {
		const exhausted = narrowSpawnGrant({ spawnableAgents: [] }, limits(0), null);
		assert.deepEqual(exhausted, { budget: 0, spawnable: [], width: null });
		assert.equal(toolsDeniedUnder(exhausted), "subagent,subagent_resume,subagent_kill");

		const granted = narrowSpawnGrant({ spawnableAgents: true, spawnBudget: 2 }, limits(null), 3);
		assert.deepEqual(granted, { budget: 2, spawnable: true, width: 3 });
		assert.equal(toolsDeniedUnder(granted), "");
	});

	void it("keeps the resume deny list and the resumed tools allowlist in agreement", async () => {
		const granted = narrowSpawnGrant({ spawnBudget: 2, spawnableAgents: true }, limits(null), null);
		const exhausted = narrowSpawnGrant({ spawnBudget: 1, spawnableAgents: true }, limits(1), null);

		const metadata = {
			version: 1 as const,
			timestamp: "2026-05-08T00:00:00.000Z",
			name: "resumed-child",
			mode: "background" as const,
			sessionMode: "lineage-only" as const,
			parentClosePolicy: "terminate" as const,
			async: true,
			trustProject: false,
			tools: "exec",
			denyTools: [],
			noContextFiles: false,
			noSession: false,
			agentConfigDir: "/tmp",
			cwd: "/tmp",
			boundarySystemPrompt: false,
		};

		assert.equal(granted.budget > 0, true);
		assert.equal(toolsDeniedUnder(granted), "");
		assert.deepEqual(await getPersistedSessionParityArgs(metadata, "background", granted.budget > 0), [
			"--tools",
			"exec,subagent_done,subagent_message,subagent_wait_answer,subagent,subagent_resume,subagent_kill,subagent_status,exec_command",
			"--no-approve",
		]);

		assert.equal(exhausted.budget > 0, false);
		assert.equal(toolsDeniedUnder(exhausted), "subagent,subagent_resume,subagent_kill");
		assert.deepEqual(await getPersistedSessionParityArgs(metadata, "background", exhausted.budget > 0), [
			"--tools",
			"exec,subagent_done,subagent_message,subagent_wait_answer",
			"--no-approve",
		]);
	});
});

isolateAmbientSpawnGrant();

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

function metadataLine(id: string, data: JsonObject) {
	return JSON.stringify({ type: "custom", customType: "pi-subagents_launch_metadata", id, data });
}

function createResumeFixture(records: JsonObject[]) {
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

	const resumeFixture: ResumeFixture = { sessionFile, launchLog };

	return resumeFixture;
}

const WIDER_LATER_RECORD: JsonObject = { denyTools: [], spawnBudget: 9, spawnableAgents: true };

const RESUME_RUNTIME = {
	isMuxAvailable: () => true,
	isHerdrAppSetup: () => true,
	getShellReadyDelayMs: () => 0,
	watchBackgroundSubagent: async () => ({ name: "", task: "", summary: "", exitCode: 0, elapsed: 0 }),
	watchSubagent: async () => ({ name: "", task: "", summary: "", exitCode: 0, elapsed: 0 }),
	startWidgetRefresh: () => {},
	getContextWindow: () => undefined,
	runningSubagents: new Map(),
};

async function waitForLaunch(log: string, attempts = 50) {
	for (let attempt = 0; attempt <= attempts; attempt += 1) {
		if (existsSync(log) && readFileSync(log, "utf8").length > 0) return true;
		// oxlint-disable-next-line no-await-in-loop -- polling: another process writes the log
		await delay(10);
	}

	return false;
}

const EXIT_SIDECAR_TEXT = JSON.stringify({ type: "done", outputTokens: 3 });

const TIMEOUT_SIDECAR_TEXT = JSON.stringify({ kind: "timeout", blocksResume: false, budget: { timeoutSeconds: 60 } });

function snapshotFiles(sessionFile: string) {
	return [sessionFile, `${sessionFile}.exit`, `${sessionFile}.timeout`].map((file) =>
		existsSync(file) ? readFileSync(file, "utf8") : "<absent>",
	);
}

function addSidecars(sessionFile: string) {
	writeFileSync(`${sessionFile}.exit`, EXIT_SIDECAR_TEXT);
	writeFileSync(`${sessionFile}.timeout`, TIMEOUT_SIDECAR_TEXT);
}

async function assertRefusedBeforeLaunch(fixture: ResumeFixture) {
	addSidecars(fixture.sessionFile);
	const before = snapshotFiles(fixture.sessionFile);

	await assert.rejects(
		resumeSubagentSession(
			{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile: fixture.sessionFile, task: "go" },
			RESUME_RUNTIME,
		),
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
		await assert.rejects(getPersistedSessionParityArgs(metadata, "background", false), /invalid skills policy field/);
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

		await resumeSubagentSession(
			{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, task: "go" },
			RESUME_RUNTIME,
		);
		assert.equal(await waitForLaunch(launchLog), true);
		assert.equal(readSubagentLaunchMetadata(sessionFile)?.invalidPolicyFields, undefined);
	});

	void it("resumes with valid false values and an explicit empty restriction list", async () => {
		const { sessionFile, launchLog } = createResumeFixture([
			{ noContextFiles: false, allowModelOverride: false, boundarySystemPrompt: false, denyTools: [], extensions: [] },
		]);

		await resumeSubagentSession(
			{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, task: "go" },
			RESUME_RUNTIME,
		);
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
		await resumeSubagentSession(
			{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, task: "go" },
			RESUME_RUNTIME,
		);
		assert.equal(await waitForLaunch(launchLog), true);
		assert.match(readFileSync(launchLog, "utf8"), /--no-approve/);
	});
});

void describe("resume of a child that never reads its task", () => {
	const originalCommand = process.env.PI_SUBAGENT_PI_COMMAND;

	afterEach(() => {
		if (originalCommand === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
		else process.env.PI_SUBAGENT_PI_COMMAND = originalCommand;
	});

	void it("survives the broken pipe when the child exits before it reads a task larger than a pipe buffer", async () => {
		const { sessionFile, launchLog } = createResumeFixture([{}]);
		const runningSubagents = new Map<string, RunningSubagent>();

		await resumeSubagentSession(
			{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, task: "x".repeat(1024 * 1024) },
			{ ...RESUME_RUNTIME, runningSubagents },
		);

		const [running] = runningSubagents.values();
		const stdin = running?.childProcess?.stdin;

		assert.ok(stdin, "the resumed background child takes its task on stdin");
		await new Promise<void>((resolve) => stdin.on("close", () => resolve()));
		assert.equal(await waitForLaunch(launchLog), true);
	});
});
