import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { describe, it } from "node:test";
import { parseArgs } from "@earendil-works/pi-coding-agent";
import { getArtifactProjectName } from "../../src/artifact-storage.ts";
import { launchBackgroundSubagentWithRuntime } from "../../src/launch/background.ts";
import { launchInteractiveSubagent } from "../../src/launch/interactive.ts";
import { coordinateSubagentLaunch } from "../../src/launch/launch-coordinator.ts";
import { subagentSessionFileId } from "../../src/session/session-files.ts";
import { childBranchName, childWorktreePath, repositoryKey, shortChildId } from "../../src/worktree/paths.ts";
import { readRecord } from "../../src/worktree/record.ts";
import { gitLine, isolateGitForSuite } from "../support/git-repository.ts";
import {
	assert,
	createTestDir,
	hasNonWhitespace,
	join,
	readNonEmptyFileEventually,
	writeExecutable,
} from "../support/index.ts";
import {
	assertNoChildWorktreeLeft,
	coordinate,
	type Fixture,
	launchContext,
	params,
	projectAgents,
	registeredWorktrees,
	startFixture,
	useFakeHerdrCoreTerminal,
	writeFakeHerdrCoreTerminal,
	write,
	writeAgent,
} from "../support/worktree-launch.ts";
import { assertChildWorktreeError } from "../support/worktree-records.ts";
import { childExited } from "../support/worktree-run-end.ts";

const WORKTREE_ENV_KEYS = [
	"PI_SUBAGENT_WORKTREE_ROOT",
	"PI_SUBAGENT_WORKTREE_PATH",
	"PI_SUBAGENT_WORKTREE_PARENT_ROOT",
	"PI_SUBAGENT_WORKTREE_RECORDS",
	"PI_SUBAGENT_WORKTREE_BRANCH",
	"PI_SUBAGENT_REPOSITORY_ROOT",
] as const;

function headerCwd(sessionFile: string) {
	const header: { cwd?: string } = JSON.parse(readFileSync(sessionFile, "utf8").split("\n")[0]);

	return header.cwd ?? "";
}

function logNextChild(fixture: Fixture, name: string) {
	const childLog = join(fixture.outer, `${name}.log`);
	process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(
		createTestDir(),
		"fake-pi",
		[
			"#!/bin/sh",
			`printf 'PI_SUBAGENT_REPOSITORY_ROOT=%s\\n' "\${PI_SUBAGENT_REPOSITORY_ROOT-unset}" > '${childLog}'`,
			`for arg in "$@"; do printf 'ARG=%s\\n' "$arg" >> '${childLog}'; done`,
			`printf 'END\\n' >> '${childLog}'`,
		].join("\n"),
	);

	return childLog;
}

async function launchLogged(fixture: Fixture, agent: string, cwd: string, parentSession: string) {
	const childLog = logNextChild(fixture, agent);

	const running = await launchBackgroundSubagentWithRuntime(params(agent), launchContext(cwd, parentSession), {
		getContextWindow: () => undefined,
	});

	await running.worktree?.claim.release();

	return readNonEmptyFileEventually(childLog, (text) => text.includes("\nEND\n"));
}

function loggedArgv(log: string) {
	return log
		.split("\n")
		.filter((line) => line.startsWith("ARG="))
		.map((line) => line.slice("ARG=".length));
}

function skillArgCount(argv: readonly string[], file: string) {
	return argv.filter((word, index) => word === file && argv[index - 1] === "--skill").length;
}

function becomeChild(envVars: Readonly<Record<string, string>>) {
	for (const key of WORKTREE_ENV_KEYS) process.env[key] = envVars[key];
}

void describe("launching into a child worktree", () => {
	isolateGitForSuite();

	void it("starts a background child in its worktree subfolder while definitions, skills, and capabilities resolve from the source", async () => {
		const fixture = startFixture();
		writeAgent(
			projectAgents(fixture),
			"writer",
			"mode: background\nauto-exit: true\nworktree: true\ncwd: pkg/sub\ntools: read,bash\nflags: --approve\nskills: probe",
		);
		const source = join(fixture.repo, "pkg", "sub");
		write(source, ".pi/skills/probe/SKILL.md", "---\nname: probe\ndescription: Probe skill.\n---\nProbe.\n");
		write(fixture.repo, "parent-edit.txt", "uncommitted\n");
		const childLog = join(fixture.outer, "child.log");
		const envLines = WORKTREE_ENV_KEYS.map((key) => `printf '${key}=%s\\n' "\${${key}-unset}" >> '${childLog}'`);
		process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(
			createTestDir(),
			"fake-pi",
			[
				"#!/bin/sh",
				`printf 'CWD=%s\\n' "$(pwd)" > '${childLog}'`,
				...envLines,
				`printf 'ARGV=%s\\n' "$*" >> '${childLog}'`,
			].join("\n"),
		);

		const running = await launchBackgroundSubagentWithRuntime(
			params("writer"),
			launchContext(fixture.repo, fixture.parentSession),
			{ getContextWindow: () => undefined },
		);

		const childId = shortChildId(subagentSessionFileId(running.sessionFile));
		const commonDir = join(fixture.repo, ".git");
		const worktreePath = childWorktreePath(fixture.root, repositoryKey(commonDir), childId);
		const childCwd = join(worktreePath, "pkg", "sub");
		const branch = childBranchName("writer", childId);
		const records = join(commonDir, "pi-subagents", childId);
		const log = await readNonEmptyFileEventually(childLog, (text) => hasNonWhitespace(text) && text.includes("ARGV="));

		assert.ok(log.includes(`CWD=${childCwd}\n`), `the child process runs in <worktree>/pkg/sub: ${log}`);
		assert.equal(headerCwd(running.sessionFile), childCwd, "the session header records the worktree subfolder");
		assert.equal(readFileSync(join(childCwd, "file.txt"), "utf8"), "base\n");
		assert.ok(!existsSync(join(childCwd, ".pi")), "the ignored .pi folders exist only in the source");
		assert.match(
			log,
			new RegExp(`--skill ${join(source, ".pi", "skills", "probe", "SKILL.md")}`),
			"skills resolve from the source",
		);
		assert.match(log, /--tools read,bash/, "capabilities come from the definition found in the source");
		assert.equal(dirname(running.sessionFile), dirname(fixture.parentSession), "session paths resolve from the source");
		assert.ok(log.includes(`PI_SUBAGENT_WORKTREE_ROOT=${fixture.root}\n`), log);
		assert.ok(log.includes(`PI_SUBAGENT_WORKTREE_PATH=${worktreePath}\n`), log);
		assert.ok(log.includes(`PI_SUBAGENT_WORKTREE_PARENT_ROOT=${fixture.repo}\n`), log);
		assert.ok(log.includes(`PI_SUBAGENT_WORKTREE_RECORDS=${records}\n`), log);
		assert.ok(log.includes(`PI_SUBAGENT_WORKTREE_BRANCH=${branch}\n`), log);
		assert.ok(log.includes(`PI_SUBAGENT_REPOSITORY_ROOT=${fixture.repo}\n`), log);

		const snapshotCommit = gitLine(fixture.repo, ["rev-parse", branch]);
		assert.equal(
			gitLine(fixture.repo, ["rev-parse", `${snapshotCommit}^`]),
			gitLine(fixture.repo, ["rev-parse", "HEAD"]),
			"the launch snapshot's parent is HEAD",
		);
		assert.equal(
			gitLine(fixture.repo, ["log", "-1", "--format=%s", snapshotCommit]),
			"pi-subagents launch snapshot",
			"the launch snapshot commit names its step",
		);
		assert.deepEqual(running.launchMetadata?.worktree, {
			childId,
			recordsFolder: records,
			worktreePath,
			branch,
			snapshotCommit,
			parentRoot: fixture.repo,
			relativeCwd: "pkg/sub",
			commonDir,
			root: fixture.root,
			repositoryRoot: fixture.repo,
		});
		assert.equal(running.launchMetadata?.cwd, source, "metadata keeps the source cwd for definitions");
		assert.equal(running.worktree?.recordsFolder, records);
		assert.equal(running.worktree?.claim.owner.pid, process.pid, "the parent holds the claim while the child runs");
		assert.equal(running.worktree?.claim.owner.sessionId, "parent-session-id");
		assert.ok(existsSync(join(records, "claim", "owner.json")));
		assert.deepEqual(await readRecord(records), running.worktree?.record);
		assert.equal(running.worktree?.record.owner.kind, "session");
		assert.equal(running.worktree?.record.state, "launching");
		await running.worktree?.claim.release();
	});

	void it("applies PI_SUBAGENT_WORKTREE=1 to agents without the field and lets worktree: false opt out", async () => {
		const fixture = startFixture();
		writeAgent(projectAgents(fixture), "plain", "mode: background");
		writeAgent(projectAgents(fixture), "optout", "mode: background\nworktree: false");
		process.env.PI_SUBAGENT_WORKTREE = "1";

		const plain = await coordinate("plain", fixture.repo, fixture.parentSession);
		const optOut = await coordinate("optout", fixture.repo, fixture.parentSession);

		assert.ok(plain.worktree, "an agent without the field gets a worktree");
		assert.equal(plain.forcedCwd, plain.worktree.created.worktreePath);
		assert.equal(dirname(dirname(plain.forcedCwd)), fixture.root);
		assert.equal(optOut.worktree, undefined);
		assert.equal(optOut.forcedCwd, undefined, "worktree: false runs in the parent's folder");
		assert.equal(optOut.worktreeFallback, undefined, "an agent that never tries a worktree has no fallback to report");
		assert.equal(optOut.launchMetadata.worktree, undefined);
		assert.equal(optOut.envVars.PI_SUBAGENT_WORKTREE_PATH, "", "a non-worktree child is told it has no worktree");
		assert.equal(optOut.envVars.PI_SUBAGENT_WORKTREE_RECORDS, "");
		assert.equal(optOut.envVars.PI_SUBAGENT_WORKTREE_ROOT, fixture.root, "the root still passes to its children");
		assert.equal(registeredWorktrees(fixture.repo).length, 2);
		await plain.worktree.claim.release();
	});

	const FALLBACK_FOLDERS = {
		none: { label: "outside any repository", reason: "it is not inside a Git repository" },
		"no-commits": { label: "in a repository without commits", reason: "its current branch has no commits yet" },
		orphan: {
			label: "on an orphan branch of a repository with commits",
			reason: "its current branch has no commits yet",
		},
	} as const;

	for (const repoKind of ["none", "no-commits", "orphan"] as const) {
		const { label, reason } = FALLBACK_FOLDERS[repoKind];

		void it(`runs worktree: true and the global default in the source folder ${label}, and names the reason`, async () => {
			const fixture = startFixture(repoKind === "orphan" ? "committed" : repoKind);

			if (repoKind === "orphan") gitLine(fixture.repo, ["checkout", "--quiet", "--orphan", "scratch"]);
			writeAgent(projectAgents(fixture), "plain", "mode: background");
			writeAgent(projectAgents(fixture), "isolated", "mode: background\nworktree: true");
			process.env.PI_SUBAGENT_WORKTREE = "1";

			for (const agent of ["plain", "isolated"]) {
				// oxlint-disable-next-line no-await-in-loop -- the two agents launch one after the other into the same folder.
				const launch = await coordinate(agent, fixture.repo, fixture.parentSession);

				assert.equal(launch.worktree, undefined, agent);
				assert.equal(launch.forcedCwd, undefined, `${agent} runs in the parent's folder`);
				assert.equal(launch.launchMetadata.worktree, undefined, agent);
				assert.deepEqual(launch.worktreeFallback, { folder: fixture.repo, reason }, agent);
			}

			assert.ok(!existsSync(fixture.root), "no worktree root is created");

			if (repoKind !== "none") assert.ok(!existsSync(join(fixture.repo, ".git", "pi-subagents")), "no records");
		});
	}

	void it("carries the fallback into the running child of a background and an interactive launch", async () => {
		const fixture = startFixture("none");
		writeAgent(projectAgents(fixture), "hidden", "mode: background\nworktree: true");
		writeAgent(projectAgents(fixture), "pane", "mode: interactive\nworktree: true");
		useFakeHerdrCoreTerminal(fixture, false);
		process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(createTestDir(), "fake-pi", "#!/bin/sh\n:\n");
		const fallback = { folder: fixture.repo, reason: "it is not inside a Git repository" };

		const background = await launchBackgroundSubagentWithRuntime(
			params("hidden"),
			launchContext(fixture.repo, fixture.parentSession),
			{ getContextWindow: () => undefined },
		);

		const interactive = await launchInteractiveSubagent(
			params("pane"),
			launchContext(fixture.repo, fixture.parentSession),
			{ getContextWindow: () => undefined, getShellReadyDelayMs: () => 0 },
		);

		assert.deepEqual(background.worktreeFallback, fallback);
		assert.deepEqual(interactive.worktreeFallback, fallback);
		assert.equal(background.worktree, undefined);
		assert.equal(interactive.worktree, undefined);
		await childExited(background);
	});

	void it("names the agent's own cwd as the folder it falls back to", async () => {
		const fixture = startFixture();
		const elsewhere = join(fixture.outer, "elsewhere");
		mkdirSync(elsewhere);
		writeAgent(projectAgents(fixture), "isolated", `mode: background\nworktree: true\ncwd: ${elsewhere}`);

		const launch = await coordinate("isolated", fixture.repo, fixture.parentSession);

		assert.equal(launch.worktree, undefined);
		assert.deepEqual(launch.worktreeFallback, { folder: elsewhere, reason: "it is not inside a Git repository" });
	});

	void it("runs a standalone child of a parent without a session file in its source folder for worktree: true and the global default", async () => {
		const fixture = startFixture();
		writeAgent(projectAgents(fixture), "plain", "mode: background\nsession-mode: standalone");
		writeAgent(projectAgents(fixture), "isolated", "mode: background\nsession-mode: standalone\nworktree: true");
		process.env.PI_SUBAGENT_WORKTREE = "1";

		for (const agent of ["plain", "isolated"]) {
			// oxlint-disable-next-line no-await-in-loop -- the two agents launch one after the other into the same folder.
			const launch = await coordinate(agent, fixture.repo, null);

			assert.equal(launch.worktree, undefined, agent);
			assert.deepEqual(
				launch.worktreeFallback,
				{ folder: fixture.repo, reason: "this session has no session file" },
				agent,
			);
		}

		assert.equal(registeredWorktrees(fixture.repo).length, 1);

		gitLine(fixture.repo, ["sparse-checkout", "set", "pkg"]);
		const sparse = await coordinate("isolated", fixture.repo, null);

		assert.deepEqual(sparse.worktreeFallback, { folder: fixture.repo, reason: "this session has no session file" });
	});

	void it("fails worktree: true and the global default in a repository Git cannot read or with sparse checkout", async () => {
		const unreadable = startFixture();
		writeFileSync(join(unreadable.repo, ".git", "config"), "[core\n");
		const damagedHead = startFixture();
		rmSync(join(damagedHead.repo, ".git", "HEAD"));
		const sparse = startFixture();
		gitLine(sparse.repo, ["sparse-checkout", "set", "pkg"]);
		process.env.PI_SUBAGENT_WORKTREE = "1";

		for (const [fixture, code] of [
			[unreadable, "repository-unreadable"],
			[damagedHead, "repository-unreadable"],
			[sparse, "sparse-checkout"],
		] as const) {
			writeAgent(projectAgents(fixture), "plain", "mode: background");
			writeAgent(projectAgents(fixture), "isolated", "mode: background\nworktree: true");
			process.env.PI_CODING_AGENT_DIR = join(fixture.outer, "agent");

			for (const agent of ["plain", "isolated"]) {
				// oxlint-disable-next-line no-await-in-loop -- each launch must fail before the next one starts.
				await assert.rejects(coordinate(agent, fixture.repo, fixture.parentSession), (error: Error) =>
					assertChildWorktreeError(error, code, fixture.repo),
				);
			}
		}
	});

	void it("removes the worktree, branch, records, and claim when the launch fails before the child starts", async () => {
		const fixture = startFixture();
		writeAgent(projectAgents(fixture), "isolated", "worktree: true\nauto-exit: true");
		writeFakeHerdrCoreTerminal(fixture, "exit 7");

		await assert.rejects(
			launchInteractiveSubagent(params("isolated"), launchContext(fixture.repo, fixture.parentSession), {
				getContextWindow: () => undefined,
				getShellReadyDelayMs: () => 0,
			}),
			/herdr-core send t7 failed/,
		);

		assertNoChildWorktreeLeft(fixture);
	});

	void it("removes the worktree, branch, records, and claim when the background child command cannot start", async () => {
		const fixture = startFixture();
		writeAgent(projectAgents(fixture), "isolated", "mode: background\nworktree: true");
		process.env.PI_SUBAGENT_PI_COMMAND = join(fixture.outer, "no-such-pi");

		await assert.rejects(
			launchBackgroundSubagentWithRuntime(params("isolated"), launchContext(fixture.repo, fixture.parentSession), {
				getContextWindow: () => undefined,
			}),
			/ENOENT/,
		);

		assertNoChildWorktreeLeft(fixture);
	});

	void it("lets a worktree child launch worktree children from its worktree under the inherited root, filing artifacts under the top-level repository", async () => {
		const fixture = startFixture();
		const globalAgents = join(fixture.outer, "agent", "agents");
		writeAgent(globalAgents, "lead", "mode: background\nworktree: true");
		writeAgent(globalAgents, "helper", "mode: background\nworktree: true");

		const lead = await coordinate("lead", join(fixture.repo, "pkg"), fixture.parentSession);

		assert.ok(lead.worktree && lead.forcedCwd);
		const leadWorktree = lead.worktree.created.worktreePath;
		write(leadWorktree, "pkg/sub/file.txt", "edited by the lead\n");
		becomeChild(lead.envVars);
		process.env.PI_SUBAGENT_WORKTREE_DIR = join(fixture.outer, "elsewhere");

		const helper = await coordinate("helper", lead.forcedCwd, lead.prepared.subagentSessionFile);

		assert.ok(helper.worktree && helper.forcedCwd);
		const helperWorktree = helper.worktree.created.worktreePath;
		assert.equal(dirname(dirname(helperWorktree)), fixture.root, "the helper uses the inherited root");
		assert.equal(helper.forcedCwd, join(helperWorktree, "pkg"));
		assert.equal(helper.launchMetadata.worktree?.parentRoot, leadWorktree, "the helper hands back to the lead");
		assert.equal(helper.worktree.created.record.parentRoot, leadWorktree);
		assert.equal(readFileSync(join(helperWorktree, "pkg/sub/file.txt"), "utf8"), "edited by the lead\n");
		assert.equal(helper.envVars.PI_SUBAGENT_WORKTREE_PARENT_ROOT, leadWorktree);
		assert.equal(helper.envVars.PI_SUBAGENT_WORKTREE_ROOT, fixture.root);
		assert.equal(helper.envVars.PI_SUBAGENT_REPOSITORY_ROOT, fixture.repo, "the repository root passes on unchanged");
		assert.equal(helper.launchMetadata.worktree?.repositoryRoot, fixture.repo);
		assert.equal(helper.launchMetadata.worktree?.commonDir, join(fixture.repo, ".git"));
		assert.ok(!existsSync(join(fixture.outer, "elsewhere")));

		becomeChild(helper.envVars);
		assert.equal(getArtifactProjectName(helper.forcedCwd), "repo", "artifacts two levels deep use the top-level name");
		await helper.worktree.claim.release();
		await lead.worktree.claim.release();
	});
});

function writeSkills(fixture: Fixture) {
	const probe = join(fixture.repo, ".pi", "skills", "probe", "SKILL.md");
	const userSkill = join(fixture.outer, "agent", "skills", "user-skill", "SKILL.md");
	write(dirname(probe), "SKILL.md", "---\nname: probe\ndescription: Probe skill.\n---\nProbe.\n");
	write(dirname(userSkill), "SKILL.md", "---\nname: user-skill\ndescription: User skill.\n---\nUser.\n");

	return { probe, userSkill };
}

void describe("skills of a child in a child worktree", () => {
	isolateGitForSuite();

	void it("passes a default-skills worktree child the skills Pi discovers at the source cwd under the child's project trust", async () => {
		const fixture = startFixture();
		const { probe, userSkill } = writeSkills(fixture);
		writeAgent(projectAgents(fixture), "trusted", "mode: background\nworktree: true\nflags: --approve");
		writeAgent(projectAgents(fixture), "untrusted", "mode: background\nworktree: true\nskills: all");

		const trusted = loggedArgv(await launchLogged(fixture, "trusted", fixture.repo, fixture.parentSession));
		const untrusted = loggedArgv(await launchLogged(fixture, "untrusted", fixture.repo, fixture.parentSession));

		assert.equal(parseArgs(trusted).projectTrustOverride, true, "Pi trusts the project for this child");
		assert.ok(trusted.includes("--no-skills"), `the worktree's own discovery is off: ${trusted.join(" ")}`);
		assert.equal(skillArgCount(trusted, probe), 1, "the source-only project skill stays available");
		assert.equal(skillArgCount(trusted, userSkill), 1, "the agent-dir skill is neither dropped nor duplicated");
		assert.ok(untrusted.includes("--no-skills"), untrusted.join(" "));
		assert.equal(skillArgCount(untrusted, probe), 0, "an untrusted child gets no project skill, as in the source cwd");
		assert.equal(skillArgCount(untrusted, userSkill), 1);
	});

	void it("reads the child's project trust the way Pi parses its command line: an option value or a word after -- is no approval", async () => {
		const fixture = startFixture();
		const { probe, userSkill } = writeSkills(fixture);
		writeAgent(
			projectAgents(fixture),
			"quoted",
			'mode: background\nworktree: true\nflags: --system-prompt "--approve"',
		);
		writeAgent(projectAgents(fixture), "terminated", "mode: background\nworktree: true\nflags: -- --approve");

		for (const agent of ["quoted", "terminated"]) {
			// oxlint-disable-next-line no-await-in-loop -- one launch at a time: each points PI_SUBAGENT_PI_COMMAND at its own log.
			const argv = loggedArgv(await launchLogged(fixture, agent, fixture.repo, fixture.parentSession));

			assert.ok(argv.includes("--approve"), `${agent}: the word is on the command line: ${argv.join(" ")}`);
			assert.equal(parseArgs(argv).projectTrustOverride, false, `${agent}: Pi does not trust the project`);
			assert.equal(skillArgCount(argv, probe), 0, `${agent}: no project skill for an untrusted child`);
			assert.equal(skillArgCount(argv, userSkill), 1, agent);
		}
	});

	void it("keeps the skill args of a child without a worktree and of a worktree child's explicit allowlist", async () => {
		const fixture = startFixture();
		const { probe, userSkill } = writeSkills(fixture);
		writeAgent(projectAgents(fixture), "ordinary", "mode: background\nflags: --approve");
		writeAgent(
			projectAgents(fixture),
			"allowlist",
			"mode: background\nworktree: true\nflags: --approve\nskills: probe",
		);

		const ordinary = loggedArgv(await launchLogged(fixture, "ordinary", fixture.repo, fixture.parentSession));
		const allowlist = loggedArgv(await launchLogged(fixture, "allowlist", fixture.repo, fixture.parentSession));

		assert.ok(
			!ordinary.includes("--no-skills") && !ordinary.includes("--skill"),
			`a child in its source cwd discovers skills itself: ${ordinary.join(" ")}`,
		);
		assert.ok(allowlist.includes("--no-skills"), allowlist.join(" "));
		assert.equal(skillArgCount(allowlist, probe), 1, "the allowlisted skill resolves from the source");
		assert.equal(skillArgCount(allowlist, userSkill), 0, "the allowlist is not widened");
	});

	void it("expands skills: @project in a worktree child from the source's gitignored .pi/skills and .agents/skills, not from a sibling worktree", async () => {
		const fixture = startFixture();
		const { probe, userSkill } = writeSkills(fixture);
		const agentsSkill = join(fixture.repo, ".agents", "skills", "agents-probe", "SKILL.md");
		write(dirname(agentsSkill), "SKILL.md", "---\nname: agents-probe\ndescription: Agents probe.\n---\nProbe.\n");
		writeFileSync(join(fixture.repo, ".git", "info", "exclude"), ".agents/\n");
		assert.equal(gitLine(fixture.repo, ["status", "--porcelain"]), "", "both skill folders are ignored");
		writeAgent(
			projectAgents(fixture),
			"selector",
			"mode: background\nworktree: true\nflags: --approve\nskills: user-skill, @project",
		);
		writeAgent(
			projectAgents(fixture),
			"selector-untrusted",
			"mode: background\nworktree: true\nskills: user-skill, @project",
		);

		const sibling = await coordinate("selector", fixture.repo, fixture.parentSession);
		assert.ok(sibling.worktree);
		const siblingRoot = sibling.worktree.created.worktreePath;
		assert.ok(
			!existsSync(join(siblingRoot, ".pi", "skills", "probe")),
			"the ignored project skill stays in the source",
		);
		assert.ok(!existsSync(join(siblingRoot, ".agents", "skills", "agents-probe")));
		const siblingOnly = join(siblingRoot, ".pi", "skills", "sibling-only", "SKILL.md");
		write(dirname(siblingOnly), "SKILL.md", "---\nname: sibling-only\ndescription: Sibling.\n---\nSibling.\n");

		const trusted = await coordinate("selector", fixture.repo, fixture.parentSession);
		const untrusted = await coordinate("selector-untrusted", fixture.repo, fixture.parentSession);

		assert.ok(trusted.skillLaunchArgs.includes("--no-skills"), trusted.skillLaunchArgs.join(" "));
		assert.equal(skillArgCount(trusted.skillLaunchArgs, probe), 1, "the source-only .pi skill reaches the child");
		assert.equal(
			skillArgCount(trusted.skillLaunchArgs, agentsSkill),
			1,
			"the source-only .agents skill reaches the child",
		);
		assert.equal(skillArgCount(trusted.skillLaunchArgs, userSkill), 1);
		assert.equal(
			skillArgCount(trusted.skillLaunchArgs, siblingOnly),
			0,
			"a skill only in a sibling worktree is not found",
		);
		assert.deepEqual(
			untrusted.skillLaunchArgs,
			["--no-skills", "--skill", userSkill, "--skill", probe, "--skill", agentsSkill],
			"the selector needs no project trust",
		);

		for (const launch of [sibling, trusted, untrusted]) {
			// oxlint-disable-next-line no-await-in-loop -- claims release one at a time, as their launches came.
			await launch.worktree?.claim.release();
		}
	});

	void it("expands skills: @project for a child without a worktree, with or without its project trust", async () => {
		const fixture = startFixture();
		const { probe, userSkill } = writeSkills(fixture);
		writeAgent(projectAgents(fixture), "trusted", "mode: background\nflags: --approve\nskills: @project");
		writeAgent(projectAgents(fixture), "untrusted", "mode: background\nskills: @project");

		const trusted = loggedArgv(await launchLogged(fixture, "trusted", fixture.repo, fixture.parentSession));
		const untrusted = loggedArgv(await launchLogged(fixture, "untrusted", fixture.repo, fixture.parentSession));

		assert.ok(trusted.includes("--no-skills"), trusted.join(" "));
		assert.equal(skillArgCount(trusted, probe), 1);
		assert.equal(skillArgCount(trusted, userSkill), 0, "a global skill is not project scope");
		assert.ok(untrusted.includes("--no-skills"), untrusted.join(" "));
		assert.equal(skillArgCount(untrusted, probe), 1, "an untrusted child gets the project's skill files");
		assert.equal(skillArgCount(untrusted, userSkill), 0);
		assert.ok(!untrusted.includes("--approve"), "the selector grants no project trust");
	});

	void it("passes an interactive trust-project worktree child the source cwd's project skills", async () => {
		const fixture = startFixture();
		const { probe } = writeSkills(fixture);
		writeAgent(projectAgents(fixture), "pane", "worktree: true\nauto-exit: true\ntrust-project: true");
		const capsuleCopy = join(fixture.outer, "capsule.json");
		writeFakeHerdrCoreTerminal(
			fixture,
			`script=$(printf '%s' "$3" | cut -d"'" -f2); cp "$(grep -o "[^']*/capsule.json" "$script" | head -n 1)" '${capsuleCopy}'; exit 7`,
		);

		await assert.rejects(
			launchInteractiveSubagent(params("pane"), launchContext(fixture.repo, fixture.parentSession), {
				getContextWindow: () => undefined,
				getShellReadyDelayMs: () => 0,
			}),
			/herdr-core send t7 failed/,
		);

		const capsule: { args: string[] } = JSON.parse(readFileSync(capsuleCopy, "utf8"));
		assert.ok(capsule.args.includes("--approve"), capsule.args.join(" "));
		assert.ok(capsule.args.includes("--no-skills"), capsule.args.join(" "));
		assert.equal(skillArgCount(capsule.args, probe), 1, "the source-only project skill reaches the pane child");
		assertNoChildWorktreeLeft(fixture);
	});
});

void describe("the repository root of a child without a worktree", () => {
	isolateGitForSuite();

	void it("keeps the inherited repository root below a worktree child despite frontmatter env, launchEnv, and deny-env", async () => {
		const fixture = startFixture();
		const globalAgents = join(fixture.outer, "agent", "agents");
		writeAgent(globalAgents, "lead", "mode: background\nworktree: true");
		writeAgent(
			globalAgents,
			"override",
			"mode: background\nworktree: false\nenv: PI_SUBAGENT_REPOSITORY_ROOT=/wrong-repo",
		);
		writeAgent(globalAgents, "denied", "mode: background\nworktree: false\ndeny-env: PI_SUBAGENT_*");
		writeAgent(globalAgents, "plain", "mode: background\nworktree: false");

		const lead = await coordinate("lead", fixture.repo, fixture.parentSession);

		assert.ok(lead.worktree && lead.forcedCwd);
		becomeChild(lead.envVars);
		const leadSession = lead.prepared.subagentSessionFile;

		const override = await launchLogged(fixture, "override", lead.forcedCwd, leadSession);
		const denied = await launchLogged(fixture, "denied", lead.forcedCwd, leadSession);

		const plain = await coordinateSubagentLaunch(
			{ ...params("plain"), launchEnv: { PI_SUBAGENT_REPOSITORY_ROOT: "/wrong-launch-env" } },
			launchContext(lead.forcedCwd, leadSession),
			{ mode: "background" },
		);

		assert.ok(override.includes(`PI_SUBAGENT_REPOSITORY_ROOT=${fixture.repo}\n`), `frontmatter env: ${override}`);
		assert.ok(denied.includes(`PI_SUBAGENT_REPOSITORY_ROOT=${fixture.repo}\n`), `deny-env: ${denied}`);
		assert.equal(plain.envVars.PI_SUBAGENT_REPOSITORY_ROOT, fixture.repo, "launchEnv");
		await lead.worktree.claim.release();
	});
});
