import { existsSync, readFileSync } from "node:fs";
import { once } from "node:events";
import { describe, it } from "node:test";
import { launchBackgroundSubagentWithRuntime } from "../../src/launch/background.ts";
import { restartSubagentForTimeoutWrapUp } from "../../src/runtime/timeout-wrap-up.ts";
import { watchBackgroundSubagent } from "../../src/runtime/wiring.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { readRecord } from "../../src/worktree/record.ts";
import { gitLine, isolateGitForSuite } from "../support/git-repository.ts";
import { assert, createTestDir, join, writeExecutable } from "../support/index.ts";
import {
	type Fixture,
	launchContext,
	params,
	projectAgents,
	startFixture,
	writeAgent,
} from "../support/worktree-launch.ts";
import { runEndNote } from "../support/worktree-run-end.ts";

/**
 * Ticket 06, timeout report-only restart: the restarted child runs in the
 * worktree with the worktree env and the worktree launch's skill args, the
 * parent keeps the claim and the record says `restarting` through the gap,
 * and nothing is captured until the run ends.
 */

async function launchWriter(fixture: Fixture): Promise<RunningSubagent> {
	writeAgent(projectAgents(fixture), "writer", "mode: background\nauto-exit: true\nworktree: true");

	return launchBackgroundSubagentWithRuntime(params("writer"), launchContext(fixture.repo, fixture.parentSession), {
		getContextWindow: () => undefined,
	});
}

/** Put the run into its soft-deadline wrap-up, as the watcher does when the warning threshold passes. */
function openWrapUp(running: RunningSubagent): void {
	running.timeoutBudget = { timeoutSeconds: 120 };
	running.timeoutWarnThreshold = 80;
	running.timeoutWrapUp = { kind: "timeout", seconds: 120, threshold: 80 };
	running.timeoutWrapUpDeadlineAt = running.startTime + 120_000;
}

/** The skill words of a logged argv: `--no-skills` and the skill files. */
function skillArgs(argv: string): string[] {
	return argv.split(" ").filter((word) => word === "--no-skills" || word.endsWith("SKILL.md"));
}

function logged(log: string, key: string): string {
	const line = log.split("\n").find((entry) => entry.startsWith(`${key}=`));

	assert.ok(line !== undefined, `the child logged ${key}: ${log}`);

	return line.slice(key.length + 1);
}

void describe("a worktree child's timeout report-only restart", () => {
	isolateGitForSuite();

	void it("runs the restarted child in the worktree, keeps the claim, and captures nothing in the gap", async () => {
		const fixture = startFixture();
		const firstLog = join(fixture.outer, "first.log");
		const wrapUpLog = join(fixture.outer, "wrap-up.log");
		process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(
			createTestDir(),
			"fake-pi",
			[
				"#!/bin/sh",
				'if [ "$PI_SUBAGENT_TIMEOUT_WRAP_UP" != "1" ]; then',
				"  printf 'changed\\n' > top.txt",
				`  printf 'ARGV=%s\\n' "$*" > '${firstLog}'`,
				"  exit 0",
				"fi",
				"cat > /dev/null",
				`exec > '${wrapUpLog}'`,
				"printf 'CWD=%s\\n' \"$(pwd)\"",
				"printf 'PATH_ENV=%s\\n' \"$PI_SUBAGENT_WORKTREE_PATH\"",
				"printf 'BRANCH_ENV=%s\\n' \"$PI_SUBAGENT_WORKTREE_BRANCH\"",
				"printf 'RECORDS_ENV=%s\\n' \"$PI_SUBAGENT_WORKTREE_RECORDS\"",
				"printf 'PARENT_ROOT_ENV=%s\\n' \"$PI_SUBAGENT_WORKTREE_PARENT_ROOT\"",
				'printf \'TIP=%s\\n\' "$(git rev-parse "$PI_SUBAGENT_WORKTREE_BRANCH")"',
				"printf 'CLAIM=%s\\n' \"$(tr -d '\\n' < \"$PI_SUBAGENT_WORKTREE_RECORDS/claim/owner.json\")\"",
				"printf 'RECORD=%s\\n' \"$(tr -d '\\n' < \"$PI_SUBAGENT_WORKTREE_RECORDS/record.json\")\"",
				"printf 'ARGV=%s\\n' \"$*\"",
			].join("\n"),
		);
		const running = await launchWriter(fixture);
		const worktree = running.worktree;
		assert.ok(worktree);
		const { record, recordsFolder } = worktree;
		openWrapUp(running);

		const result = await watchBackgroundSubagent(running);

		const log = readFileSync(wrapUpLog, "utf8");
		assert.equal(logged(log, "CWD"), record.worktreePath, "the restarted child runs in the worktree");
		assert.equal(logged(log, "PATH_ENV"), record.worktreePath);
		assert.equal(logged(log, "BRANCH_ENV"), record.branch);
		assert.equal(logged(log, "RECORDS_ENV"), recordsFolder);
		assert.equal(logged(log, "PARENT_ROOT_ENV"), fixture.repo);
		assert.equal(logged(log, "TIP"), record.snapshotCommit, "nothing was captured in the gap");
		assert.match(logged(log, "CLAIM"), new RegExp(`"pid":${process.pid}`), "the parent still holds the claim");
		assert.match(logged(log, "RECORD"), /"state": "(restarting|running)"/);

		const firstArgv = logged(readFileSync(firstLog, "utf8"), "ARGV");
		assert.ok(skillArgs(firstArgv).includes("--no-skills"), `the worktree launch passes source skills: ${firstArgv}`);
		assert.deepEqual(skillArgs(logged(log, "ARGV")), skillArgs(firstArgv), "the restart keeps the launch's skill args");

		assert.match(runEndNote(result), /## Worktree handoff/, "the run end captures once the run ended");
		assert.ok(!existsSync(record.worktreePath));
		assert.equal((await readRecord(recordsFolder)).state, "captured");
	});

	void it("keeps the claim and the state restarting when the restart cannot start", async () => {
		const fixture = startFixture();
		process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(createTestDir(), "fake-pi", "#!/bin/sh\nexit 0\n");
		const running = await launchWriter(fixture);
		const worktree = running.worktree;
		assert.ok(worktree && running.childProcess);

		if (running.childProcess.exitCode === null) await once(running.childProcess, "exit");
		openWrapUp(running);
		process.env.PI_SUBAGENT_PI_COMMAND = join(fixture.outer, "no-such-pi");

		await assert.rejects(restartSubagentForTimeoutWrapUp(running, { getShellReadyDelayMs: () => 0 }), /ENOENT/);

		assert.equal((await readRecord(worktree.recordsFolder)).state, "restarting");
		assert.ok(existsSync(join(worktree.recordsFolder, "claim", "owner.json")), "the claim stays held");
		assert.ok(existsSync(worktree.record.worktreePath), "the folder stays");
		assert.equal(gitLine(fixture.repo, ["rev-parse", worktree.record.branch]), worktree.record.snapshotCommit);
		await worktree.claim.release();
	});
});
