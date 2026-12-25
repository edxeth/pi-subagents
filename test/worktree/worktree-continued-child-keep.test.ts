import { watchBackgroundSubagent } from "../../src/child-run/watch/child-watch.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { afterEach, describe, it } from "node:test";
import { launchBackgroundSubagentWithRuntime } from "../../src/launch/process/background.ts";
import { finishWorktreeRun } from "../../src/worktree/lifecycle/worktree-run-end.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { recordContinuedChild } from "../../src/worktree/keep-marker.ts";
import { readRecord } from "../../src/worktree/record.ts";
import { gitLine, gitOut, isolateGitForSuite } from "../support/git-repository.ts";
import { assert, createTestDir, join } from "../support/index.ts";
import { killFixtureGroups } from "../support/process-groups.ts";
import {
	assertNoChildWorktreeLeft,
	type Fixture,
	launchContext,
	params,
	writeAgent,
} from "../support/worktree-launch.ts";
import {
	childExited,
	exitedResult,
	launchBackground,
	RECORD_HOLDING_RUNTIME,
	runEndNote,
	startWriter,
	useFakePi,
	worktreeOf,
} from "../support/worktree-run-end.ts";

const FOLDER_KEYS = ["PI_SUBAGENT_FOLDER_WORKTREE", "PI_SUBAGENT_FOLDER_WORKTREE_RECORDS"] as const;

interface Report {
	folderWorktree: string;
	folderRecords: string;
	keptAtStart: string;
}

async function readReport(path: string) {
	for (let tries = 0; !existsSync(path) || readFileSync(path, "utf8").split("\n").length < 4; tries += 1) {
		if (tries > 400) throw new Error(`the fake subagent never wrote ${path}`);
		// oxlint-disable-next-line no-await-in-loop -- poll until the fake child wrote its report
		await new Promise((resolve) => setTimeout(resolve, 25));
	}

	const [folderWorktree = "", folderRecords = "", keptAtStart = ""] = readFileSync(path, "utf8").split("\n");

	return { folderWorktree, folderRecords, keptAtStart } satisfies Report;
}

function reportingPi() {
	const report = join(createTestDir(), "report.txt");

	useFakePi(
		`{ echo "$PI_SUBAGENT_FOLDER_WORKTREE"; echo "$PI_SUBAGENT_FOLDER_WORKTREE_RECORDS"; if [ -n "$PI_SUBAGENT_FOLDER_WORKTREE_RECORDS" ] && [ -d "$PI_SUBAGENT_FOLDER_WORKTREE_RECORDS/keep" ]; then echo kept; else echo none; fi; } > '${report}'`,
	);

	return report;
}

async function asProcessWith<T>(report: Report, body: () => Promise<T>) {
	process.env.PI_SUBAGENT_FOLDER_WORKTREE = report.folderWorktree;
	process.env.PI_SUBAGENT_FOLDER_WORKTREE_RECORDS = report.folderRecords;

	try {
		return await body();
	} finally {
		for (const key of FOLDER_KEYS) delete process.env[key];
	}
}

async function launchAgent(fixture: Fixture, agent: string, cwd: string) {
	const report = reportingPi();

	await launchBackgroundSubagentWithRuntime(
		params(agent),
		launchContext(cwd, fixture.parentSession),
		RECORD_HOLDING_RUNTIME,
	);

	return readReport(report);
}

interface Chain {
	fixture: Fixture;
	writer: RunningSubagent;
	writerSaw: Report;
	keeperSaw: Report;
}

async function launchChain(options: {
	via?: "intermediate";
	policy: "continue" | "terminate";
	where: "inside" | "outside";
}) {
	const fixture = startWriter("background");
	const agents = join(fixture.outer, "agent", "agents");
	writeAgent(agents, "keeper", `mode: background\nworktree: false\nparent-close-policy: ${options.policy}`);
	writeAgent(agents, "middle", "mode: background\nworktree: false\nparent-close-policy: terminate");
	const writerReport = reportingPi();
	const writer = await launchBackground(fixture);
	const writerSaw = await readReport(writerReport);
	const inside = join(worktreeOf(writer).record.worktreePath, "pkg");
	const cwd = options.where === "inside" ? inside : fixture.repo;

	const keeperSaw = await asProcessWith(writerSaw, async () => {
		if (options.via !== "intermediate") return launchAgent(fixture, "keeper", cwd);

		const middleSaw = await launchAgent(fixture, "middle", inside);

		return asProcessWith(middleSaw, () => launchAgent(fixture, "keeper", cwd));
	});

	return { fixture, writer, writerSaw, keeperSaw } satisfies Chain;
}

function stageOnlyChange(worktree: string) {
	writeFileSync(join(worktree, "top.txt"), "staged version\n");
	gitOut(worktree, ["add", "top.txt"]);
	writeFileSync(join(worktree, "top.txt"), "later unstaged version\n");
}

void describe("a worktree whose folder a subagent with parent-close-policy: continue works in", () => {
	isolateGitForSuite();

	afterEach(() => {
		for (const key of [...FOLDER_KEYS, "PI_SUBAGENT_DISABLE_MESSAGING"]) delete process.env[key];
		killFixtureGroups();
	});

	void it("is neither captured nor removed at the child's run end, and the result says how to remove it", async () => {
		const { fixture, writer } = await launchChain({ policy: "continue", where: "inside" });
		const { record, recordsFolder } = worktreeOf(writer);
		stageOnlyChange(record.worktreePath);

		const result = await watchBackgroundSubagent(writer);

		const note = runEndNote(result);
		assert.ok(note.includes(`The child worktree ${record.worktreePath} was kept`), note);
		assert.match(note, /nothing was captured/);
		assert.ok(note.includes(`git worktree remove '${record.worktreePath}'`), note);
		assert.equal(gitLine(fixture.repo, ["rev-parse", record.branch]), record.snapshotCommit, "the branch did not move");
		assert.equal(gitOut(record.worktreePath, ["show", ":top.txt"]), "staged version\n", "the index is untouched");
		assert.equal(readFileSync(join(record.worktreePath, "top.txt"), "utf8"), "later unstaged version\n");
		assert.equal((await readRecord(recordsFolder)).state, "stopping");
		assert.ok(!existsSync(join(recordsFolder, "claim")), "the claim is released");
	});

	void it("says the folder is kept for the continued subagent and how to remove it, also when the child is not proven stopped", async () => {
		const fixture = startWriter("background");
		useFakePi("true");
		const running = await launchBackground(fixture);
		await childExited(running);
		const { record, recordsFolder } = worktreeOf(running);
		await recordContinuedChild(recordsFolder, { name: "k-grand", cwd: record.worktreePath });

		const result = await finishWorktreeRun(running, exitedResult(running, { timeoutKillFailed: true }));

		const note = runEndNote(result);
		assert.match(note, /parent-close-policy: continue works in this folder \(recorded: k-grand\)/);
		assert.ok(note.includes(`git worktree remove '${record.worktreePath}'`), note);
		assert.match(note, /not proven stopped: the runtime could not confirm that its kill stopped the child/);
		assert.doesNotMatch(note, /leftover sweep/);
		assert.ok(existsSync(record.worktreePath));
		assert.equal(gitLine(fixture.repo, ["rev-parse", record.branch]), record.snapshotCommit, "nothing was captured");
	});

	void it("is recorded before the subagent starts, with messaging off", async () => {
		process.env.PI_SUBAGENT_DISABLE_MESSAGING = "1";

		const { writer, writerSaw, keeperSaw } = await launchChain({ policy: "continue", where: "inside" });

		const { record, recordsFolder } = worktreeOf(writer);
		assert.deepEqual([writerSaw.folderWorktree, writerSaw.folderRecords], [record.worktreePath, recordsFolder]);
		assert.equal(keeperSaw.keptAtStart, "kept");
	});

	void it("is recorded when a terminate subagent without a worktree launches the continued one in the same folder", async () => {
		const { fixture, writer, keeperSaw } = await launchChain({
			via: "intermediate",
			policy: "continue",
			where: "inside",
		});

		const { record } = worktreeOf(writer);

		const result = await watchBackgroundSubagent(writer);

		assert.equal(keeperSaw.keptAtStart, "kept");
		assert.match(runEndNote(result), /nothing was captured/);
		assert.ok(existsSync(record.worktreePath));
		assert.equal(gitLine(fixture.repo, ["rev-parse", record.branch]), record.snapshotCommit);
	});

	void it("is still captured and removed when the subagent in its folder ends with it (terminate)", async () => {
		const { fixture, writer, keeperSaw } = await launchChain({ policy: "terminate", where: "inside" });

		await watchBackgroundSubagent(writer);

		assert.equal(keeperSaw.keptAtStart, "none");
		assertNoChildWorktreeLeft(fixture);
	});

	void it("is still captured and removed when the continued subagent works outside it, which gets no folder worktree", async () => {
		const { fixture, writer, keeperSaw } = await launchChain({ policy: "continue", where: "outside" });

		await watchBackgroundSubagent(writer);

		assert.deepEqual(keeperSaw, { folderWorktree: "", folderRecords: "", keptAtStart: "none" });
		assertNoChildWorktreeLeft(fixture);
	});
});
