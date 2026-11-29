import { setTimeout as delay } from "node:timers/promises";
import { mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { loadAgentDefaults } from "../../src/agents/definitions.ts";
import { getArtifactProjectName } from "../../src/artifact-storage.ts";
import type { SubagentLaunchContext } from "../../src/launch/prep.ts";
import { resolveSubagentCwd } from "../../src/launch/runtime-paths.ts";
import { resetSpawnWidthForTest } from "../../src/runtime/spawn-width.ts";
import { resetSubagentStateForTest } from "../../src/runtime/wiring.ts";
import { WORKTREE_NOTE_SECTION } from "../../src/tools/worktree-child-hooks.ts";
import { cancelVerifiedRun } from "../../src/vf/run/client.ts";
import { launchVerifiedFanOut } from "../../src/vf/run/launch.ts";
import { readVerifiedRunManifest, type VerifiedCandidateSpec } from "../../src/vf/run/types.ts";
import { assert, createTestDir } from "../support/index.ts";
import { extensionContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { subagentDoneExtension } from "../support/project.ts";
import { gitRun as run, setupVerifiedRunFixture } from "../support/verified-runs.ts";
import { isolateGitForSuite } from "../support/git-repository.ts";
import { trustProjectForTest } from "../support/project-trust.ts";
import { beforeAgentStartEvent } from "../tools/extension-events.ts";

const RUN_TIMEOUT = 120_000;

const ATTEMPT_WAIT_MS = "60000";

const WORKTREE_ENV_KEYS = [
	"PI_SUBAGENT_WORKTREE_ROOT",
	"PI_SUBAGENT_WORKTREE_PATH",
	"PI_SUBAGENT_WORKTREE_PARENT_ROOT",
	"PI_SUBAGENT_WORKTREE_RECORDS",
	"PI_SUBAGENT_WORKTREE_BRANCH",
	"PI_SUBAGENT_REPOSITORY_ROOT",
] as const;

let fixtureRoot = "";

afterEach(() => {
	resetSubagentStateForTest();
	resetSpawnWidthForTest();
	delete process.env.TEST_CAPTURE_DIR;
	delete process.env.TEST_DELAY_BEFORE_MS;

	if (fixtureRoot) {
		rmSync(fixtureRoot, { recursive: true, force: true });
		fixtureRoot = "";
	}
});

function worktreeEnvOf(env: Readonly<Record<string, string | null>>) {
	return Object.fromEntries(WORKTREE_ENV_KEYS.map((key) => [key, env[key] ?? null]));
}

function expectedWorktreeEnv(spec: VerifiedCandidateSpec, root: string, repoRoot: string) {
	return {
		PI_SUBAGENT_WORKTREE_ROOT: root,
		PI_SUBAGENT_WORKTREE_PATH: spec.worktree,
		PI_SUBAGENT_WORKTREE_PARENT_ROOT: repoRoot,
		PI_SUBAGENT_WORKTREE_RECORDS: join(repoRoot, ".git", "pi-subagents", basename(spec.worktree)),
		PI_SUBAGENT_WORKTREE_BRANCH: spec.internalBranch,
		PI_SUBAGENT_REPOSITORY_ROOT: repoRoot,
	};
}

interface AttemptCapture {
	session: string;
	worktreeEnv: Record<string, string | null>;
}

async function readCaptures(captureDir: string, count: number) {
	for (let poll = 0; poll < 200; poll += 1) {
		const names = readdirSync(captureDir).filter((name) => name.startsWith("argv-"));

		if (names.length >= count) {
			return names.map((name) => {
				const capture: AttemptCapture = JSON.parse(readFileSync(join(captureDir, name), "utf8"));

				return capture;
			});
		}

		// oxlint-disable-next-line no-await-in-loop -- poll: each look follows the previous sleep.
		await delay(100);
	}

	throw new Error(`fewer than ${count} attempts started in ${captureDir}`);
}

async function callTool(recorder: ExtensionRecorder, toolName: string, input: Record<string, string>) {
	const results = await recorder.emitAndCollect(
		{ type: "tool_call" as const, toolCallId: "call-1", toolName, input },
		extensionContext(),
	);

	return results.find((result) => result?.block === true);
}

function setupProject() {
	const fixture = setupVerifiedRunFixture();
	const { repo, parent } = fixture;
	fixtureRoot = parent;
	const agents = join(repo, ".pi", "agents");
	mkdirSync(join(agents, "verifiers"), { recursive: true });
	writeFileSync(
		join(agents, "vf-worker.md"),
		"---\ndescription: vf test agent\nllm-as-a-verifier: true\nflags: --approve\n---\nAgent body.\n",
	);
	writeFileSync(
		join(agents, "verifiers", "default.md"),
		"---\nmodel: deepseek/deepseek-v4-flash\nenv: |\n  DEEPSEEK_API_KEY=test-verifier-key\n---\n",
	);
	writeFileSync(join(repo, ".gitignore"), ".pi/skills/\n");
	run(repo, "add", "-A");
	run(repo, "commit", "-q", "-m", "agent definition");
	const probe = join(repo, ".pi", "skills", "probe", "SKILL.md");
	mkdirSync(dirname(probe), { recursive: true });
	writeFileSync(probe, "---\nname: probe\ndescription: Probe skill.\n---\nProbe.\n");

	const ctx: SubagentLaunchContext = {
		cwd: repo,
		isProjectTrusted: trustProjectForTest(repo),
		sessionManager: {
			getSessionFile: () => join(parent, "parent-session.jsonl"),
			getSessionId: () => "parent-session",
			getLeafId: () => null,
		},
	};

	return { ...fixture, probe, ctx };
}

void describe("verified fan-out attempts get the worktree child contract", () => {
	isolateGitForSuite();

	void it("gives every attempt its worktree env, the repository root, and the source skills, and the attempt's child extension guards the parent", async () => {
		const { repo, parent, fakePi, captureDir, probe, ctx } = setupProject();
		const agentDefs = loadAgentDefaults("vf-worker", undefined, repo, resolveSubagentCwd, repo);
		assert.ok(agentDefs, "the vf-worker agent loads");
		process.env.PI_SUBAGENT_PI_COMMAND = fakePi;
		process.env.PI_SUBAGENT_VF_MOCK_VERIFIER = JSON.stringify({ goodMarker: "VF-GOOD", midMarker: "VF-MID" });
		process.env.PI_ARTIFACT_PROJECT_ROOT = createTestDir();
		process.env.TEST_CAPTURE_DIR = captureDir;
		process.env.TEST_DELAY_BEFORE_MS = ATTEMPT_WAIT_MS;

		const { running, runDir } = await launchVerifiedFanOut(
			{ name: "vf-run", title: "VF run", task: "do the thing", agent: "vf-worker" },
			agentDefs,
			ctx,
		);

		try {
			const specs = readVerifiedRunManifest(runDir).request.candidates;
			const repoRoot = realpathSync(repo);
			const root = join(parent, "worktrees");
			assert.equal(specs.length, 3);

			for (const spec of specs) {
				assert.deepEqual(worktreeEnvOf(spec.env), expectedWorktreeEnv(spec, root, repoRoot), `w${spec.index}`);
				assert.ok(
					spec.args.includes("--no-skills"),
					`the worktree's own skill discovery is off: ${spec.args.join(" ")}`,
				);
				assert.ok(spec.args.includes(probe), `the source-only project skill stays available: ${spec.args.join(" ")}`);
			}

			for (const capture of await readCaptures(captureDir, specs.length)) {
				const spec = specs.find((candidate) => candidate.sessionFile === capture.session);
				assert.ok(spec, `a capture belongs to an attempt: ${capture.session}`);
				assert.deepEqual(capture.worktreeEnv, expectedWorktreeEnv(spec, root, repoRoot), `w${spec.index} process`);
			}

			const [first] = specs;

			for (const key of WORKTREE_ENV_KEYS) process.env[key] = first.env[key];
			const recorder = new ExtensionRecorder();
			subagentDoneExtension(recorder.api);
			const parentFile = join(repoRoot, "README.md");
			const blocked = await callTool(recorder, "write", { path: parentFile, content: "x" });
			assert.equal(blocked?.block, true, "a write into the parent checkout is blocked");
			assert.ok(blocked?.reason?.includes(parentFile), blocked?.reason);
			assert.ok(blocked?.reason?.includes(join(first.worktree, "README.md")), blocked?.reason);
			assert.equal(
				await callTool(recorder, "write", { path: join(first.worktree, "notes.md"), content: "x" }),
				undefined,
				"a write inside the attempt's worktree is allowed",
			);

			const event = beforeAgentStartEvent("Base prompt.");
			await recorder.emitAndCollect(event, extensionContext());
			const note = event.systemPromptOptions.sections[WORKTREE_NOTE_SECTION] ?? "";
			assert.ok(note.includes(first.worktree), `the note names the attempt's worktree: ${note}`);
			assert.ok(note.includes(first.internalBranch), note);

			assert.equal(
				getArtifactProjectName(first.worktree),
				basename(repoRoot),
				"the attempt's artifacts are filed under the repository's name, not its worktree folder's",
			);
			assert.equal(run(repo, "status", "--porcelain"), "", "the parent checkout is unchanged");
		} finally {
			await cancelVerifiedRun(runDir, { timeoutMs: RUN_TIMEOUT });
			assert.ok(running.completionPromise);
			await running.completionPromise;
		}
	});
});
