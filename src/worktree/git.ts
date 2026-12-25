import { spawn } from "node:child_process";
import { hasErrorCode } from "../error-code.ts";

const INHERITED_LOCATION_VARS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"] as const;

const BASE_ARGS = ["--no-pager", "-c", "color.ui=never"] as const;

export interface GitCallOptions {
	env?: Readonly<Record<string, string>>;
	input?: string;
}

interface GitOutcome {
	status: number | null;
	stdout: string;
	stderr: string;
}

export class GitError extends Error {
	readonly cwd: string;
	readonly args: readonly string[];
	readonly status: number | null;
	readonly stderr: string;

	constructor(message: string, cwd: string, args: readonly string[], status: number | null, stderr: string) {
		super(message);
		this.name = "GitError";
		this.cwd = cwd;
		this.args = args;
		this.status = status;
		this.stderr = stderr;
	}
}

function cleanedEnvironment(extra: Readonly<Record<string, string>> | undefined) {
	const env: NodeJS.ProcessEnv = { ...process.env };

	for (const key of INHERITED_LOCATION_VARS) delete env[key];

	return extra ? { ...env, ...extra } : env;
}

function describeStartFailure(error: Error) {
	return hasErrorCode(error, "ENOENT") ? "git executable not found on PATH" : error.message;
}

export function runGit(cwd: string, args: readonly string[], options: GitCallOptions = {}) {
	return new Promise<GitOutcome>((resolve, reject) => {
		const child = spawn("git", [...BASE_ARGS, ...args], {
			cwd,
			env: cleanedEnvironment(options.env),
			stdio: ["pipe", "pipe", "pipe"],
		});

		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];

		child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
		child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
		child.on("error", (error) => {
			reject(
				new GitError(`git ${args[0]} could not start in ${cwd}: ${describeStartFailure(error)}`, cwd, args, null, ""),
			);
		});
		child.on("close", (status) => {
			resolve({
				status,
				stdout: Buffer.concat(stdout).toString("utf8"),
				stderr: Buffer.concat(stderr).toString("utf8"),
			});
		});
		child.stdin.on("error", (error) => {
			const gitExitedBeforeReadingInput = hasErrorCode(error, "EPIPE");

			if (!gitExitedBeforeReadingInput) reject(error);
		});
		child.stdin.end(options.input ?? "");
	});
}

export function gitFailure(cwd: string, args: readonly string[], outcome: GitOutcome) {
	const ending = outcome.status === null ? "was ended by a signal" : `failed (exit ${outcome.status})`;
	const detail = outcome.stderr.trim() || outcome.stdout.trim();

	return new GitError(
		`git ${args.join(" ")} ${ending} in ${cwd}${detail ? `: ${detail}` : ""}`,
		cwd,
		args,
		outcome.status,
		outcome.stderr,
	);
}

export async function git(cwd: string, args: readonly string[], options: GitCallOptions = {}) {
	const outcome = await runGit(cwd, args, options);

	if (outcome.status !== 0) throw gitFailure(cwd, args, outcome);

	return outcome.stdout;
}

export function quoteForShell(word: string) {
	return `'${word.replaceAll("'", "'\\''")}'`;
}

export function stripFinalNewline(output: string) {
	return output.endsWith("\n") ? output.slice(0, -1) : output;
}

export function splitNul(output: string) {
	const records = output.split("\0");

	if (records.at(-1) === "") records.pop();

	return records;
}

export async function readBranchTip(cwd: string, branch: string) {
	const args = ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`];
	const outcome = await runGit(cwd, args);

	if (outcome.status === 0) return outcome.stdout.trim();

	const quietVerifyFoundNoRef = outcome.status === 1 && outcome.stdout === "";

	if (quietVerifyFoundNoRef) return null;

	throw gitFailure(cwd, args, outcome);
}

export function readStatus(topLevel: string) {
	return git(topLevel, ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none", "-z"]);
}
