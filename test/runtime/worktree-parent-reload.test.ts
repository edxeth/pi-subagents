import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { afterEach, describe, it } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { getLiveSlotCount } from "../../src/runtime/spawn-width.ts";
import { runningSubagents } from "../../src/runtime/state.ts";
import { readRecord } from "../../src/worktree/record.ts";
import { isolateAmbientSpawnGrant } from "../support/ambient-spawn-grant.ts";
import { gitOut, isolateGitForSuite } from "../support/git-repository.ts";
import { assert, join } from "../support/index.ts";
import { resetSubagentStateForTest } from "../support/project.ts";
import { type ParentRuntime, reloadParentRuntime, startParentRuntime } from "../support/pi-parent-runtime.ts";
import { type Fixture, startFixture, writeAgent } from "../support/worktree-launch.ts";
import { useFakePi } from "../support/worktree-run-end.ts";
import { readOwnerFile } from "../support/worktree-records.ts";

/**
 * Pi's `/reload` emits `session_shutdown` with
 * reason `reload` and then `session_start` in the same process, after it
 * evaluated the extension module afresh. The parent process stays, so a
 * running worktree child keeps running, its claim stays with the same owner,
 * its record says `running`, and its later result is captured by its run
 * end and delivered to the reloaded runtime. The runtimes here are loaded by
 * Pi's own extension loader, so each one is a separate module evaluation.
 */

isolateAmbientSpawnGrant();

interface ReloadFixture extends Fixture {
	agentDir: string;
	/** The child keeps running until this file exists. */
	release: string;
	/** The child writes its PID here once it changed its worktree. */
	pidFile: string;
	/** The child notes here the signal or exit status it ended with, so a failure names how it ended. */
	endFile: string;
}

const runtimes: ParentRuntime[] = [];

const childPids: number[] = [];

/** Release files of every fixture, so a child a failed test left running ends. */
const releases: string[] = [];

/** A repository with the global worktree agent `writer`, whose fake pi changes a file and waits for the release file. */
function startReloadFixture(extra = ""): ReloadFixture {
	const fixture = startFixture();
	const agentDir = join(fixture.outer, "agent");
	const release = join(fixture.outer, "release");
	const pidFile = join(fixture.outer, "child.pid");
	const endFile = join(fixture.outer, "child.end");

	releases.push(release);
	// Launch prompts and artifacts stay in the fixture.
	process.env.PI_ARTIFACT_PROJECT_ROOT = join(fixture.outer, "history");

	writeAgent(
		join(agentDir, "agents"),
		"writer",
		`description: Writes\nmode: background\nauto-exit: true\nworktree: true${extra}`,
	);
	useFakePi(
		[
			`trap 'echo TERM >> "${endFile}"; exit 143' TERM`,
			`trap 'echo HUP >> "${endFile}"; exit 129' HUP`,
			`trap 'echo "exit $?" >> "${endFile}"' EXIT`,
			"printf 'changed\\n' > top.txt",
			`echo $$ > '${pidFile}.tmp' && mv '${pidFile}.tmp' '${pidFile}'`,
			`while [ ! -e '${release}' ]; do sleep 0.05; done`,
		].join("\n"),
	);

	return { ...fixture, agentDir, release, pidFile, endFile };
}

async function poll<T>(
	what: string,
	read: () => T | undefined | Promise<T | undefined>,
	timeoutMs = 10_000,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;

	while (Date.now() < deadline) {
		// oxlint-disable-next-line no-await-in-loop -- poll: each read follows the previous delay.
		const value = await read();

		if (value !== undefined) return value;

		// oxlint-disable-next-line no-await-in-loop -- poll: each read follows the previous delay.
		await new Promise((resolve) => setTimeout(resolve, 25));
	}

	throw new Error(`timed out waiting for ${what}`);
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);

		return true;
	} catch {
		return false;
	}
}

/** What this suite reads of a launch result and of a delivered report: the child's id. */
const CHILD_ID_DETAILS = Type.Object({ id: Type.String() });

interface LaunchedChild {
	id: string;
	pid: number;
	recordsFolder: string;
}

/** Start the parent, launch `writer` through the subagent tool, and wait until the child runs in its worktree. */
async function launchWriter(fixture: ReloadFixture, sessionManager: SessionManager): Promise<LaunchedChild> {
	const parent = await startParentRuntime(fixture.repo, fixture.agentDir, sessionManager, "startup");

	runtimes.push(parent);

	const started = await parent.callSubagentTool({
		agent: "writer",
		name: "writer-child",
		title: "writer child",
		task: "Change files.",
	});

	const { details } = started;

	assert.ok(Value.Check(CHILD_ID_DETAILS, details), JSON.stringify(started));

	const pid = await poll("the child's PID", () =>
		existsSync(fixture.pidFile) ? Number(readFileSync(fixture.pidFile, "utf8")) : undefined,
	);

	childPids.push(pid);

	const recordsRoot = join(fixture.repo, ".git", "pi-subagents");
	const [childId] = readdirSync(recordsRoot);

	assert.ok(childId, "the launch wrote the records folder");

	const recordsFolder = join(recordsRoot, childId);

	await poll("the running record", async () =>
		(await readRecord(recordsFolder)).state === "running" ? true : undefined,
	);

	return { id: details.id, pid, recordsFolder };
}

function lastRuntime(): ParentRuntime {
	const runtime = runtimes.at(-1);

	assert.ok(runtime, "a parent runtime was started");

	return runtime;
}

function resultsOf(runtime: ParentRuntime, id: string) {
	return runtime.sent.filter(
		(message) =>
			message.customType === "subagent_result" &&
			Value.Check(CHILD_ID_DETAILS, message.details) &&
			message.details.id === id,
	);
}

/** Reload the parent while `child` runs and check that it kept everything. */
async function reloadAndCheckKept(fixture: ReloadFixture, sessionManager: SessionManager, child: LaunchedChild) {
	const owner = readOwnerFile(child.recordsFolder);
	const reloaded = await reloadParentRuntime(lastRuntime(), fixture.repo, fixture.agentDir, sessionManager);

	runtimes.push(reloaded);
	// A SIGTERM from a wrong shutdown path would have landed by now.
	await new Promise((resolve) => setTimeout(resolve, 300));

	assert.equal(
		isAlive(child.pid),
		true,
		`the child keeps running across the parent reload (it ended with: ${existsSync(fixture.endFile) ? readFileSync(fixture.endFile, "utf8").trim() : "no note, so SIGKILL or never started"})`,
	);
	assert.deepEqual(readOwnerFile(child.recordsFolder), owner, "the same owner holds the claim");
	assert.equal((await readRecord(child.recordsFolder)).state, "running", "the record still says running");
	assert.ok(runningSubagents.has(child.id), "the reloaded runtime tracks the child");
	assert.equal(getLiveSlotCount(), 1, "the child still holds its spawn slot");
	assert.deepEqual(
		runtimes.flatMap((runtime) => runtime.errors),
		[],
	);

	return reloaded;
}

void describe("worktree children across a parent reload", () => {
	isolateGitForSuite();
	afterEach(async () => {
		for (const release of releases.splice(0)) writeFileSync(release, "");

		for (const pid of childPids.splice(0)) {
			try {
				process.kill(-pid, "SIGKILL");
			} catch {
				// The child already exited.
			}
		}

		const runtime = runtimes.at(-1);

		runtimes.length = 0;
		await runtime?.runner.emit({ type: "session_shutdown", reason: "quit" });
		resetSubagentStateForTest();
	});

	for (const policy of ["terminate", "continue"] as const) {
		void it(`keeps a ${policy}-policy child, its claim and its watcher; the reloaded parent gets the captured result`, async () => {
			const fixture = startReloadFixture(policy === "continue" ? "\nparent-close-policy: continue" : "");
			const sessionManager = SessionManager.open(fixture.parentSession);
			const child = await launchWriter(fixture, sessionManager);
			const [launched] = runtimes;

			assert.ok(launched);

			const reloaded = await reloadAndCheckKept(fixture, sessionManager, child);

			writeFileSync(fixture.release, "");

			const [result] = await poll("the child's result", () => {
				const results = resultsOf(reloaded, child.id);

				return results.length > 0 ? results : undefined;
			});

			assert.match(result?.text ?? "", /## Worktree handoff/, "the run end captured the work and handed it back");
			assert.deepEqual(resultsOf(launched, child.id), [], "nothing went to the stale runtime");
			const record = await readRecord(child.recordsFolder);

			assert.equal(record.state, "captured");
			assert.equal(
				gitOut(fixture.repo, ["show", `${record.branch}:top.txt`]),
				"changed\n",
				"the branch holds the work",
			);
			assert.ok(!existsSync(join(child.recordsFolder, "claim")), "the run end released the claim");
			assert.ok(!runningSubagents.has(child.id), "the finished child left the registry");
			assert.equal(getLiveSlotCount(), 0, "its old watcher released the slot it held");
			assert.deepEqual(
				runtimes.flatMap((runtime) => runtime.errors),
				[],
			);
		});
	}

	void it("still terminates and captures a terminate-policy child when the reloaded parent exits", async () => {
		const fixture = startReloadFixture();
		const sessionManager = SessionManager.open(fixture.parentSession);
		const child = await launchWriter(fixture, sessionManager);
		const reloaded = await reloadAndCheckKept(fixture, sessionManager, child);

		runtimes.length = 0;
		await reloaded.runner.emit({ type: "session_shutdown", reason: "quit" });

		assert.equal(isAlive(child.pid), false, "the parent exit terminated the child");
		const record = await readRecord(child.recordsFolder);

		assert.equal(record.state, "captured", "the exit captured the stopped child within its budget");
		assert.equal(gitOut(fixture.repo, ["show", `${record.branch}:top.txt`]), "changed\n");
		assert.ok(!existsSync(join(child.recordsFolder, "claim")), "the claim is released");
		assert.equal(runningSubagents.size, 0, "the exit emptied the registry");
		assert.deepEqual(reloaded.errors, []);
	});
});
