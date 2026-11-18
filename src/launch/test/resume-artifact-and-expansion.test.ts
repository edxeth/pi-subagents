import { basename } from "node:path";
import { expandSubagentTask } from "../task-expansion.ts";
import {
	after,
	assert,
	before,
	createTestDir,
	describe,
	it,
	join,
	writeFileSync,
} from "../../../test/support/index.ts";
import { writeResumeTaskArtifactForTest } from "../../../test/support/project.ts";

function artifactSessionDir(artifactPath: string): string {
	const match = artifactPath.match(/\/([^/]+)\/context\/[^/]+\.md$/);

	if (!match?.[1]) throw new Error(`Unexpected artifact path ${artifactPath}`);

	return match[1];
}

function writeSessionFirstLine(dir: string, firstLine: string, fileName = "fallback-id.jsonl"): string {
	const sessionFile = join(dir, fileName);
	writeFileSync(sessionFile, `${firstLine}\n`);

	return sessionFile;
}

void describe("resume task artifact session header", () => {
	// Keep artifacts out of the real history root.
	const originalRoot = process.env.PI_ARTIFACT_PROJECT_ROOT;
	before(() => {
		process.env.PI_ARTIFACT_PROJECT_ROOT = createTestDir();
	});
	after(() => {
		if (originalRoot === undefined) delete process.env.PI_ARTIFACT_PROJECT_ROOT;
		else process.env.PI_ARTIFACT_PROJECT_ROOT = originalRoot;
	});

	const fallbackCases: Array<[string, string]> = [
		["malformed JSON", "{not json"],
		["JSON null", "null"],
		["a JSON array", "[1,2]"],
		["a JSON number", "42"],
		["a non-string id", '{"type":"session","id":7}'],
		["an empty id", '{"type":"session","id":""}'],
		["a dot-only id", '{"type":"session","id":".."}'],
	];

	for (const [label, firstLine] of fallbackCases) {
		void it(`falls back to the file name for the session id when the header is ${label}`, () => {
			const dir = createTestDir();

			const artifactPath = writeResumeTaskArtifactForTest(
				"resume-child",
				"task",
				writeSessionFirstLine(dir, firstLine),
				dir,
			);

			assert.equal(artifactSessionDir(artifactPath), "fallback-id");
		});
	}

	void it("uses the caller cwd when the header cwd is missing or not a string", () => {
		const dir = createTestDir();
		const headerDir = createTestDir();
		const withHeaderCwd = writeSessionFirstLine(dir, JSON.stringify({ type: "session", id: "abc", cwd: headerDir }));

		const withBadCwd = writeSessionFirstLine(
			dir,
			JSON.stringify({ type: "session", id: "abc", cwd: 5 }),
			"bad-cwd.jsonl",
		);

		const fromHeader = writeResumeTaskArtifactForTest("resume-child", "task", withHeaderCwd, dir);
		const fromCaller = writeResumeTaskArtifactForTest("resume-child", "task", withBadCwd, dir);

		assert.equal(artifactSessionDir(fromHeader), "abc");
		assert.equal(artifactSessionDir(fromCaller), "abc");
		assert.ok(fromHeader.includes(`/${basename(headerDir)}/artifacts/`), "header cwd selects the project");
		assert.ok(fromCaller.includes(`/${basename(dir)}/artifacts/`), "caller cwd selects the project");
	});

	void it("falls back to the file name when the session file does not exist", () => {
		const dir = createTestDir();

		const artifactPath = writeResumeTaskArtifactForTest(
			"resume-child",
			"task",
			join(dir, "missing-session.jsonl"),
			dir,
		);

		assert.equal(artifactSessionDir(artifactPath), "missing-session");
	});
});

void describe("task expansion shell failures", () => {
	void it("reports the exit code with the command output", async () => {
		const dir = createTestDir();

		const expanded = await expandSubagentTask("before !`echo out; echo err >&2; exit 3` after", {
			enabled: true,
			cwd: dir,
		});

		assert.equal(
			expanded,
			"before [task shell failed with code 3: echo out; echo err >&2; exit 3\nout\n[stderr]\nerr] after",
		);
	});

	void it("reports the error message when a failing command prints nothing", async () => {
		const dir = createTestDir();

		const expanded = await expandSubagentTask("!`exit 4`", { enabled: true, cwd: dir });

		assert.match(expanded, /^\[task shell failed with code 4: exit 4\n.*\]$/s);
	});

	void it("runs placeholders in order and replaces each in place", async () => {
		const dir = createTestDir();

		const expanded = await expandSubagentTask("a !`echo 1` b !`echo 2` c", { enabled: true, cwd: dir });

		assert.equal(expanded, "a 1 b 2 c");
	});
});
