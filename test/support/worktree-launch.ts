import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { coordinateSubagentLaunch } from "../../src/launch/launch-coordinator.ts";
import type { SubagentLaunchContext } from "../../src/launch/prep.ts";
import { repositoryKey } from "../../src/worktree/paths.ts";
import { createCommittedRepository, gitOut } from "./git-repository.ts";
import { assert, createTestDir, join, SESSION_HEADER, writeExecutable } from "./index.ts";

/** Fixtures for launching subagents into child worktrees: a parent checkout, its session, agents, and leftover checks. */

export interface Fixture {
	outer: string;
	/** The parent checkout: a committed repository whose `.pi/` folder is ignored. */
	repo: string;
	parentSession: string;
	/** The default worktree root: `<PI_CODING_AGENT_DIR>/worktrees`. */
	root: string;
}

export function write(root: string, relativePath: string, content: string): void {
	const file = join(root, relativePath);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, content);
}

/** An agent definition in `agentsFolder` (a project's `.pi/agents` or the agent dir's `agents`). */
export function writeAgent(agentsFolder: string, name: string, frontmatter: string): void {
	write(agentsFolder, `${name}.md`, `---\nname: ${name}\n${frontmatter}\n---\nYou write.`);
}

export function projectAgents(fixture: Fixture): string {
	return join(fixture.repo, ".pi", "agents");
}

function writeParentSession(path: string, cwd: string): void {
	write(dirname(path), path.slice(dirname(path).length + 1), `${JSON.stringify({ ...SESSION_HEADER, cwd })}\n`);
}

/**
 * A parent checkout at `<outer>/repo` with an ignored `.pi/` folder (so agent
 * definitions and skills exist only in the source, never in a child worktree),
 * a parent session file outside it, and `PI_CODING_AGENT_DIR` at `<outer>/agent`.
 */
export function startFixture(repoKind: "committed" | "no-commits" | "none" = "committed"): Fixture {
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

	return { outer, repo, parentSession, root: join(outer, "agent", "worktrees") };
}

export function launchContext(cwd: string, parentSession: string | null): SubagentLaunchContext {
	return {
		cwd,
		sessionManager: {
			getSessionFile: () => parentSession,
			getSessionId: () => "parent-session-id",
			getLeafId: () => null,
		},
	};
}

export function params(agent: string) {
	return { name: `${agent}-child`, title: `${agent} child`, task: "Change files.", agent };
}

export function coordinate(agent: string, cwd: string, parentSession: string | null) {
	return coordinateSubagentLaunch(params(agent), launchContext(cwd, parentSession), { mode: "background" });
}

export function registeredWorktrees(repo: string): string[] {
	return gitOut(repo, ["worktree", "list", "--porcelain"])
		.split("\n")
		.filter((line) => line.startsWith("worktree "));
}

/** No folder, registration, branch, records folder, or claim of a child worktree is left. */
export function assertNoChildWorktreeLeft(fixture: Fixture): void {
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

/**
 * Put a fake herdr-core first on PATH and make Pi run in its terminal t1. `run` opens terminal t7 unless `runCase`
 * replaces it; `sendCase` handles `send t7 <text>`, the text in $3. Other calls succeed with no output.
 */
export function writeFakeHerdrCoreTerminal(fixture: Fixture, sendCase: string, runCase?: string): void {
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

/** A fake herdr-core terminal; when `execute` is set it runs the command it is sent in a shell, as a terminal would. */
export function useFakeHerdrCoreTerminal(fixture: Fixture, execute: boolean): void {
	writeFakeHerdrCoreTerminal(fixture, execute ? 'sh -c "$3" >/dev/null 2>&1 &' : ":");
}
