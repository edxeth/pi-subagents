/**
 * Fixture repository, Git, and session helpers shared by the child-worktree
 * live scripts (test-e2e-live-worktrees.mjs, test-live-herdr-worktree.mjs).
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { getAssistantTexts, parseJsonl } from "./live-test-common.mjs";

const BACKTICK = "\u0060";

const FIXTURE_IDENTITY = [
	"-c",
	"user.name=Live Fixture",
	"-c",
	"user.email=live-fixture@example.invalid",
	"-c",
	"commit.gpgsign=false",
	"-c",
	"core.hooksPath=/dev/null",
];

export const HANDOFF_HEADER = "## Worktree handoff";

/**
 * Git without the user's or the system's configuration, so hooks, attributes,
 * and settings on the test machine cannot change fixture behavior. The live
 * scripts pass the same variables to every Pi process they start.
 */
export const GIT_ISOLATION_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

export function git(cwd, args) {
	return execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		env: { ...process.env, ...GIT_ISOLATION_ENV },
	});
}

function gitOk(cwd, args) {
	try {
		return { ok: true, out: git(cwd, args) };
	} catch (error) {
		return { ok: false, out: String(error.stderr ?? error.message) };
	}
}

/**
 * A repository with one commit and every kind of uncommitted parent change the
 * launch snapshot must carry: unstaged, staged, untracked, plus an ignored file
 * that it must not carry. The space in the folder name exercises the quoting
 * of the handoff command.
 */
export function createFixtureRepo(tmpRoot) {
	const repo = join(tmpRoot, "fixture repo");
	mkdirSync(repo, { recursive: true });
	git(repo, ["init", "-q", "-b", "main"]);
	writeFileSync(join(repo, "notes.txt"), "notes-base\n");
	writeFileSync(join(repo, "beta.txt"), "beta-base\n");
	writeFileSync(join(repo, "guard.txt"), "guard-base\n");
	writeFileSync(join(repo, "parent-wip.txt"), "wip-base\n");
	writeFileSync(join(repo, "staged.txt"), "staged-base\n");
	writeFileSync(join(repo, ".gitignore"), "ignored.log\n");
	git(repo, ["add", "-A"]);
	git(repo, [...FIXTURE_IDENTITY, "commit", "-q", "-m", "fixture base"]);
	writeFileSync(join(repo, "parent-wip.txt"), "wip-base\nparent-unstaged-change\n");
	writeFileSync(join(repo, "staged.txt"), "staged-base\nparent-staged-change\n");
	git(repo, ["add", "staged.txt"]);
	writeFileSync(join(repo, "untracked-wip.txt"), "parent-untracked\n");
	writeFileSync(join(repo, "ignored.log"), "parent-ignored\n");

	return repo;
}

/** Everything a child must not change in the parent checkout: HEAD, index, status, and file bytes. */
export function parentState(repo) {
	const files = git(repo, ["ls-files", "-co", "--exclude-standard"]).split("\n").filter(Boolean).toSorted();

	return {
		head: git(repo, ["rev-parse", "HEAD"]).trim(),
		index: git(repo, ["ls-files", "-s"]),
		status: git(repo, ["status", "--porcelain", "--untracked-files=all"]),
		files: Object.fromEntries(files.map((file) => [file, readFileSync(join(repo, file), "utf8")])),
	};
}

export function sameState(left, right) {
	return JSON.stringify(left) === JSON.stringify(right);
}

export function toolCalls(events) {
	return events
		.filter((event) => event.type === "message" && event.message?.role === "assistant")
		.flatMap((event) => event.message.content ?? [])
		.filter((part) => part.type === "toolCall")
		.map((part) => ({ name: part.name, arguments: part.arguments }));
}

export function messageText(message) {
	return (message.content ?? [])
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

export function parseHandoff(text) {
	const start = text.indexOf(HANDOFF_HEADER);

	if (start < 0) return null;
	const block = text.slice(start);

	const fact = (label) =>
		block.match(new RegExp("- " + label + ": " + BACKTICK + "([^" + BACKTICK + "]+)" + BACKTICK))?.[1] ?? null;

	const fence = BACKTICK.repeat(3);
	const commands = [...block.matchAll(new RegExp(fence + "sh\\n([^\\n]+)\\n" + fence, "g"))].map((match) => match[1]);

	return {
		block,
		branch: fact("Child branch"),
		snapshot: fact("Launch snapshot"),
		previous: fact("Previous capture"),
		capture: fact("Capture commit"),
		commands,
	};
}

export function launchMetadataOf(events) {
	return (
		events.find((event) => event.type === "custom" && event.customType === "pi-subagents_launch_metadata")?.data ?? null
	);
}

export function launchMetadata(sessionFile) {
	return launchMetadataOf(parseJsonl(sessionFile));
}

export function childSummary(childSessionFile) {
	const events = parseJsonl(childSessionFile);

	return {
		sessionFile: childSessionFile,
		cwd: events.find((event) => event.type === "session")?.cwd ?? null,
		toolCalls: toolCalls(events),
		toolResults: events
			.filter((event) => event.type === "message" && event.message?.role === "toolResult")
			.map((event) => ({
				tool: event.message.toolName,
				isError: event.message.isError === true,
				text: messageText(event.message).slice(0, 600),
			})),
		finalText: getAssistantTexts(events).at(-1) ?? "",
	};
}

export function branchExists(repo, branch) {
	return gitOk(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).ok;
}

export function showFile(repo, rev, path) {
	const result = gitOk(repo, ["show", `${rev}:${path}`]);

	return result.ok ? result.out : null;
}

export function recordsRoot(repo) {
	return join(repo, ".git", "pi-subagents");
}

export function gitEvidence(repo) {
	return {
		status: git(repo, ["status", "--porcelain", "--untracked-files=all"]),
		branches: git(repo, ["branch", "-a", "-vv", "--no-color"]),
		worktrees: git(repo, ["worktree", "list", "--porcelain"]),
		records: existsSync(recordsRoot(repo)) ? readdirSync(recordsRoot(repo)) : [],
	};
}
