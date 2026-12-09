import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { coordinateSubagentLaunch } from "../../src/launch/launch-coordinator.ts";
import type { SubagentLaunchContext } from "../../src/launch/prep.ts";
import { repositoryKey } from "../../src/worktree/paths.ts";
import { createCommittedRepository, gitOut } from "./git-repository.ts";
import { trustProjectForTest } from "./project-trust.ts";
import { assert, createTestDir, join, SESSION_HEADER, writeExecutable } from "./index.ts";

export interface Fixture {
	outer: string;
	repo: string;
	parentSession: string;
	root: string;
}

export function write(root: string, relativePath: string, content: string) {
	const file = join(root, relativePath);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, content);
}

export function writeAgent(agentsFolder: string, name: string, frontmatter: string) {
	write(agentsFolder, `${name}.md`, `---\nname: ${name}\n${frontmatter}\n---\nYou write.`);
}

export function projectAgents(fixture: Fixture) {
	return join(fixture.repo, ".pi", "agents");
}

function writeParentSession(path: string, cwd: string) {
	write(dirname(path), path.slice(dirname(path).length + 1), `${JSON.stringify({ ...SESSION_HEADER, cwd })}\n`);
}

export function startFixture(repoKind: "committed" | "no-commits" | "none" = "committed") {
	const outer = realpathSync(createTestDir());
	const repo = join(outer, "repo");

	if (repoKind === "committed") {
		createCommittedRepository(repo, { ".gitignore": ".pi/\n", "pkg/sub/file.txt": "base\n", "top.txt": "top\n" });
	} else {
		mkdirSync(repo, { recursive: true });

		if (repoKind === "no-commits") gitOut(repo, ["init", "--quiet", "--initial-branch=main"]);
	}

	const parentSession = join(outer, "sessions", "parent.jsonl");
	writeParentSession(parentSession, repo);
	process.env.PI_CODING_AGENT_DIR = join(outer, "agent");
	process.env.PI_SUBAGENT_CACHE_DIR = join(outer, "cache");

	return { outer, repo, parentSession, root: join(outer, "cache", "worktrees") };
}

export function launchContext(cwd: string, parentSession: string | null) {
	return {
		cwd,
		isProjectTrusted: trustProjectForTest(cwd),
		sessionManager: {
			getSessionFile: () => parentSession,
			getSessionId: () => "parent-session-id",
			getLeafId: () => null,
		},
	} satisfies SubagentLaunchContext;
}

export function params(agent: string) {
	return { name: `${agent}-child`, title: `${agent} child`, task: "Change files.", agent };
}

export function coordinate(agent: string, cwd: string, parentSession: string | null) {
	return coordinateSubagentLaunch(params(agent), launchContext(cwd, parentSession), { mode: "background" });
}

export function registeredWorktrees(repo: string) {
	return gitOut(repo, ["worktree", "list", "--porcelain"])
		.split("\n")
		.filter((line) => line.startsWith("worktree "));
}

export function assertNoChildWorktreeLeft(fixture: Fixture) {
	assert.equal(registeredWorktrees(fixture.repo).length, 1, "the worktree registration is gone");
	assert.equal(gitOut(fixture.repo, ["branch", "--list", "pi-subagents/*"]).trim(), "", "the child branch is gone");
	const recordsRoot = join(fixture.repo, ".git", "pi-subagents");
	assert.deepEqual(
		existsSync(recordsRoot) ? readdirSync(recordsRoot) : [],
		[],
		"the records folder and claim are gone",
	);
	const repoFolder = join(fixture.root, repositoryKey(join(fixture.repo, ".git")));
	assert.deepEqual(existsSync(repoFolder) ? readdirSync(repoFolder) : [], [], "the worktree folder is gone");
}

export function writeFakeHerdrCoreTerminal(fixture: Fixture, sendCase: string, runCase?: string) {
	const binDir = join(fixture.outer, "bin");
	mkdirSync(binDir, { recursive: true });
	const run = runCase ?? `printf '%s\\n' '{"address":"t7","agent":"sh","parent":"t1","state":"live","turn":0}'`;
	writeExecutable(
		binDir,
		"herdr-core",
		[
			"#!/bin/sh",
			'case "$1" in',
			`  get) printf '{"address":"%s","state":"live","labels":{"where":"t1"}}\\n' "$2" ;;`,
			`  run) ${run} ;;`,
			`  send) ${sendCase} ;;`,
			"esac",
		].join("\n"),
	);
	process.env.PATH = `${binDir}:${process.env.PATH ?? ""}`;
	process.env.HC_TERMINAL_ID = "t1";
}

export function useFakeHerdrCoreTerminal(fixture: Fixture, execute: boolean) {
	writeFakeHerdrCoreTerminal(fixture, execute ? 'sh -c "$3" >/dev/null 2>&1 &' : ":");
}
