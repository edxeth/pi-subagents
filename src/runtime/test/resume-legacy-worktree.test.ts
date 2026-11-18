import { realpathSync } from "node:fs";
import { resumeSubagentSession, type ResumeServiceRuntime } from "../resume-service.ts";
import { isolateAmbientSpawnGrant } from "../../../test/support/ambient-spawn-grant.ts";
import { createCommittedRepository, gitOut, isolateGitForSuite } from "../../../test/support/git-repository.ts";
import {
	assert,
	createTestDir,
	describe,
	existsSync,
	hasNonWhitespace,
	it,
	join,
	mkdirSync,
	readFileSync,
	readNonEmptyFileEventually,
	SESSION_HEADER,
	writeExecutable,
	writeFileSync,
} from "../../../test/support/index.ts";
import { writeSubagentLaunchMetadataEntryForTest } from "../../../test/support/project.ts";

/**
 * A session launched before child worktrees existed has no
 * `worktree` record in its launch metadata, and it resumes as before even when
 * the global default `PI_SUBAGENT_WORKTREE=1` is on.
 */

isolateAmbientSpawnGrant();

/** A neutral resume runtime with no watchers. */
function createResumeRuntime(): ResumeServiceRuntime {
	const emptyResult = { name: "", task: "", summary: "", exitCode: 0, elapsed: 0 };
	const emptyWatch = async () => emptyResult;

	return {
		isMuxAvailable: () => true,
		getShellReadyDelayMs: () => 0,
		watchBackgroundSubagent: emptyWatch,
		watchSubagent: emptyWatch,
		getWatcherSignal: (_running, controller) => controller.signal,
		startWidgetRefresh: () => {},
		getContextWindow: () => undefined,
		runningSubagents: new Map(),
	};
}

/** The launch metadata a background child got before this feature: no `worktree` field. */
async function writeLegacySession(sessionFile: string, repo: string, agentDir: string): Promise<void> {
	mkdirSync(join(sessionFile, ".."), { recursive: true });
	writeFileSync(sessionFile, `${JSON.stringify({ ...SESSION_HEADER, cwd: repo })}\n`);
	await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
		version: 1,
		timestamp: new Date().toISOString(),
		name: "legacy-child",
		agent: "writer",
		mode: "background",
		sessionMode: "lineage-only",
		autoExit: true,
		parentClosePolicy: "terminate",
		async: true,
		denyTools: [],
		noContextFiles: false,
		noSession: false,
		agentConfigDir: agentDir,
		cwd: repo,
		boundarySystemPrompt: false,
	});
}

/** Resume `sessionFile` with a fake pi that logs its cwd and argv to `childLog`; returns the log. */
async function resumeLogged(sessionFile: string, childLog: string): Promise<string> {
	process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(
		createTestDir(),
		"fake-pi",
		[
			"#!/bin/sh",
			"cat > /dev/null",
			`printf 'CWD=%s\\n' "$(pwd)" > '${childLog}'`,
			`printf 'ARGV=%s\\n' "$*" >> '${childLog}'`,
		].join("\n"),
	);

	await resumeSubagentSession({ sessionFile, task: "Continue." }, createResumeRuntime());

	return readNonEmptyFileEventually(childLog, (text) => hasNonWhitespace(text) && text.includes("ARGV="));
}

void describe("resuming a session launched before child worktrees", () => {
	isolateGitForSuite();

	void it("runs in the original cwd with unchanged args and creates no worktree, records, or claim under PI_SUBAGENT_WORKTREE=1", async () => {
		const outer = realpathSync(createTestDir());
		const repo = createCommittedRepository(join(outer, "repo"));
		const agentDir = join(outer, "agent");
		const sessionFile = join(outer, "sessions", "legacy.jsonl");
		process.env.PI_CODING_AGENT_DIR = agentDir;
		await writeLegacySession(sessionFile, repo, agentDir);

		delete process.env.PI_SUBAGENT_WORKTREE;
		const baseline = await resumeLogged(sessionFile, join(outer, "baseline.log"));
		process.env.PI_SUBAGENT_WORKTREE = "1";
		const withDefault = await resumeLogged(sessionFile, join(outer, "global-default.log"));

		assert.ok(withDefault.startsWith(`CWD=${repo}\n`), `the child resumes in the original cwd: ${withDefault}`);
		assert.equal(withDefault, baseline, "the global default changes neither the cwd nor the args");
		assert.ok(withDefault.includes(`--session ${sessionFile}`), withDefault);
		assert.ok(!existsSync(join(repo, ".git", "pi-subagents")), "no records folder or claim is created");
		assert.ok(!existsSync(join(agentDir, "worktrees")), "no worktree root is created");
		assert.equal(
			gitOut(repo, ["worktree", "list", "--porcelain"])
				.split("\n")
				.filter((line) => line.startsWith("worktree ")).length,
			1,
			"no worktree is registered",
		);
		assert.equal(gitOut(repo, ["branch", "--list", "pi-subagents/*"]).trim(), "", "no child branch is created");
		assert.equal(readFileSync(sessionFile, "utf8").includes('"worktree"'), false, "no worktree record is added");
	});
});
