import { buildBackgroundLaunchPlan } from "../background.ts";
import { trustProjectForTest } from "../../../../test/support/project-trust.ts";
import {
	assert,
	createTestDir,
	describe,
	existsSync,
	it,
	join,
	mkdirSync,
	readFileSync,
	SESSION_HEADER,
	writeFileSync,
} from "../../../../test/support/index.ts";

async function planAndReadTaskArtifact(options: {
	agentBody?: string;
	agentFrontmatter?: string[];
	cwd?: string;
	task: string;
}) {
	const cwd = options.cwd ?? createTestDir();
	mkdirSync(cwd, { recursive: true });
	process.env.PI_SUBAGENT_CACHE_DIR = join(cwd, "artifacts");
	mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
	writeFileSync(
		join(cwd, ".pi", "agents", "expander.md"),
		[
			"---",
			"name: expander",
			"mode: background",
			"auto-exit: true",
			...(options.agentFrontmatter ?? []),
			"---",
			options.agentBody ?? "You receive prepared task context.",
		].join("\n"),
	);
	const parentSession = join(cwd, "parent.jsonl");
	writeFileSync(parentSession, `${JSON.stringify(SESSION_HEADER)}\n`);

	const { args } = await buildBackgroundLaunchPlan(
		{
			name: "expand-child",
			title: "Expand child",
			task: options.task,
			agent: "expander",
		},
		{
			cwd,
			isProjectTrusted: trustProjectForTest(cwd),
			sessionManager: {
				getSessionFile: () => parentSession,
				getSessionId: () => "parent-session-id",
				getLeafId: () => null,
			},
		},
	);

	const taskFile = args.at(-1)?.replace(/^@/, "") ?? "";

	return {
		cwd,
		taskArtifact: readFileSync(taskFile, "utf8"),
	};
}

void describe("subagent task expansion", () => {
	void it("expands command placeholders in the child task artifact when the agent opts in", async () => {
		const { taskArtifact } = await planAndReadTaskArtifact({
			agentFrontmatter: ["task-expansion: shell"],
			task: [
				"Summarize this prepared context.",
				"",
				"Inline: !`printf inline-marker`",
				"",
				"```!",
				"printf block-marker",
				"```",
			].join("\n"),
		});

		assert.match(taskArtifact, /Inline: inline-marker/);
		assert.match(taskArtifact, /block-marker/);
		assert.doesNotMatch(taskArtifact, /!`printf inline-marker`/);
	});

	void it("leaves command placeholders literal without agent opt-in", async () => {
		const { taskArtifact } = await planAndReadTaskArtifact({
			task: "Inline: !`printf inline-marker`",
		});

		assert.match(taskArtifact, /Inline: !`printf inline-marker`/);
		assert.doesNotMatch(taskArtifact, /Inline: inline-marker/);
	});

	void it("does not expand placeholders outside the explicit task text", async () => {
		const { taskArtifact } = await planAndReadTaskArtifact({
			agentBody: "Identity marker: !`printf identity-marker`",
			agentFrontmatter: ["task-expansion: shell"],
			task: "Task marker: !`printf task-marker`",
		});

		assert.match(taskArtifact, /Task marker: task-marker/);
		assert.match(taskArtifact, /Identity marker: !`printf identity-marker`/);
		assert.doesNotMatch(taskArtifact, /Identity marker: identity-marker/);
	});

	void it("runs commands from the child cwd and exposes PI_WORKSPACE without shell-source substitution", async () => {
		const base = createTestDir();
		const cwd = join(base, "workspace-$(touch${IFS}injected)");

		const { taskArtifact } = await planAndReadTaskArtifact({
			cwd,
			agentFrontmatter: ["task-expansion: shell"],
			task: 'Workspace: !`printf "%s" "${PI_WORKSPACE}"`',
		});

		assert.match(taskArtifact, /Workspace: /);
		assert.ok(taskArtifact.includes(`Workspace: ${cwd}`));
		assert.equal(existsSync(join(cwd, "injected")), false);
	});

	void it("does not expand inline placeholders inside ordinary Markdown code fences", async () => {
		const { cwd, taskArtifact } = await planAndReadTaskArtifact({
			agentFrontmatter: ["task-expansion: shell"],
			task: [
				"```sh",
				"literal !`touch should-not-run && printf SHOULD_NOT_RUN`",
				"```",
				"Actual: !`printf actual-marker`",
			].join("\n"),
		});

		assert.match(taskArtifact, /literal !`touch should-not-run && printf SHOULD_NOT_RUN`/);
		assert.match(taskArtifact, /Actual: actual-marker/);
		assert.equal(existsSync(join(cwd, "should-not-run")), false);
	});

	void it("executes mixed inline and fenced placeholders in source order", async () => {
		const { taskArtifact } = await planAndReadTaskArtifact({
			agentFrontmatter: ["task-expansion: shell"],
			task: [
				"Create: !`printf ordered > order.txt && printf created`",
				"Read it back:",
				"```!",
				"cat order.txt",
				"```",
			].join("\n"),
		});

		assert.match(taskArtifact, /Create: created/);
		assert.match(taskArtifact, /Read it back:\nordered/);
		assert.doesNotMatch(taskArtifact, /task shell failed/);
	});

	void it("runs multiple commands from one fenced shell block", async () => {
		const { taskArtifact } = await planAndReadTaskArtifact({
			agentFrontmatter: ["task-expansion: shell"],
			task: [
				"Block output:",
				"```!",
				"printf 'alpha\\n' > block-output.txt",
				"printf 'beta\\n' >> block-output.txt",
				"cat block-output.txt",
				"```",
			].join("\n"),
		});

		assert.match(taskArtifact, /Block output:\nalpha\nbeta/);
		assert.doesNotMatch(taskArtifact, /task shell failed/);
	});

	void it("expands repeated placeholders without reprocessing command output", async () => {
		const { taskArtifact } = await planAndReadTaskArtifact({
			agentFrontmatter: ["task-expansion: shell"],
			task: [
				"First: !`printf repeated-marker`",
				"Second: !`printf repeated-marker`",
				"```!",
				"printf '!`printf nested-marker`'",
				"```",
			].join("\n"),
		});

		assert.match(taskArtifact, /First: repeated-marker/);
		assert.match(taskArtifact, /Second: repeated-marker/);
		assert.match(taskArtifact, /!`printf nested-marker`/);
		assert.doesNotMatch(taskArtifact, /nested-marker(?!`)/);
	});
});
