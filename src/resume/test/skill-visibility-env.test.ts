import { mkdirSync, writeFileSync } from "node:fs";

import { resumeSubagentSession, type ResumeServiceRuntime } from "../resume-service.ts";
import type { PersistedSubagentLaunchMetadata } from "../../session/session-files.ts";
import { untilChildExits } from "../../../test/support/child-exit.ts";
import {
	assert,
	createTestDir,
	afterEach,
	describe,
	it,
	join,
	readFileSync,
	writeExecutable,
} from "../../../test/support/index.ts";
import { isolateAmbientSpawnGrant } from "../../../test/support/ambient-spawn-grant.ts";
import { writeLaunchMetadataEntry } from "../../../test/support/child-session-records.ts";

function createSkillFixtureDir() {
	const dir = createTestDir();

	for (const name of ["context7", "tdd"]) {
		const skillDir = join(dir, "skills", name);
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(
			join(skillDir, "SKILL.md"),
			`---\nname: ${name}\ndescription: ${name} test skill.\n---\n\n# ${name}\n`,
		);
	}

	return dir;
}

function createResumeRuntime() {
	const emptyResult = { name: "", task: "", summary: "", exitCode: 0, elapsed: 0 };
	const emptyWatch = async () => emptyResult;

	const resumeServiceRuntime: ResumeServiceRuntime = {
		isMuxAvailable: () => true,
		isHerdrAppSetup: () => true,
		watchBackgroundSubagent: emptyWatch,
		watchSubagent: emptyWatch,
		startWidgetRefresh: () => {},
		getContextWindow: () => undefined,
		runningSubagents: new Map(),
	};

	return resumeServiceRuntime;
}

isolateAmbientSpawnGrant();

function writeCapturePi(dir: string, envLog: string) {
	return writeExecutable(
		dir,
		"capture-pi",
		`#!/usr/bin/env bash\nprintf 'V=%s' "\${PI_SUBAGENT_SKILL_VISIBILITY-UNSET}" > '${envLog}'\ncat > /dev/null\n`,
	);
}

async function resumeAndCapture(dir: string, skills: string | undefined) {
	const envLog = join(dir, `env-${Math.random().toString(36).slice(2)}.log`);
	const bin = writeCapturePi(dir, envLog);
	const originalCommand = process.env.PI_SUBAGENT_PI_COMMAND;
	process.env.PI_SUBAGENT_PI_COMMAND = bin;

	try {
		const sessionFile = join(dir, `child-${Math.random().toString(36).slice(2)}.jsonl`);
		writeFileSync(
			sessionFile,
			`${JSON.stringify({ type: "session", version: 3, id: "child", timestamp: new Date().toISOString(), cwd: dir })}\n`,
		);

		const metadata: PersistedSubagentLaunchMetadata = {
			version: 1,
			timestamp: new Date().toISOString(),
			name: "visibility-child",
			agent: "scout",
			mode: "background",
			sessionMode: "lineage-only",
			autoExit: true,
			parentClosePolicy: "terminate",
			async: true,
			denyTools: [],
			noContextFiles: false,
			noSession: false,
			agentConfigDir: dir,
			cwd: dir,
			boundarySystemPrompt: false,
		};

		if (skills) metadata.skills = skills;

		await writeLaunchMetadataEntry(sessionFile, metadata);

		const running = await resumeSubagentSession(
			{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, task: "Visibility env probe." },
			createResumeRuntime(),
		);

		await untilChildExits(running.childProcess);

		return readFileSync(envLog, "utf8");
	} finally {
		if (originalCommand == null) delete process.env.PI_SUBAGENT_PI_COMMAND;
		else process.env.PI_SUBAGENT_PI_COMMAND = originalCommand;
	}
}

void describe("skill visibility env on resume", () => {
	const savedVisibility = process.env.PI_SUBAGENT_SKILL_VISIBILITY;
	const savedPiCommand = process.env.PI_SUBAGENT_PI_COMMAND;
	afterEach(() => {
		if (savedVisibility === undefined) delete process.env.PI_SUBAGENT_SKILL_VISIBILITY;
		else process.env.PI_SUBAGENT_SKILL_VISIBILITY = savedVisibility;

		if (savedPiCommand === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
		else process.env.PI_SUBAGENT_PI_COMMAND = savedPiCommand;
	});

	void it("resumes with the persisted annotation spec in the child env", async () => {
		const dir = createSkillFixtureDir();
		assert.equal(await resumeAndCapture(dir, "context7=auto, tdd"), "V=context7=auto");
	});

	void it("clears an inherited visibility value when the persisted skills have no annotations", async () => {
		const dir = createSkillFixtureDir();
		process.env.PI_SUBAGENT_SKILL_VISIBILITY = "context7=auto";
		assert.match(await resumeAndCapture(dir, "tdd"), /^V=(|UNSET)$/);
	});
});
