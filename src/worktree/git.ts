import { spawn } from "node:child_process";

/**
 * Asynchronous Git runner for the parent process.
 *
 * Every call runs `git` without a shell, with no pager and no color, and with
 * the inherited location variables below dropped, so a caller's shell cannot
 * point Git at another repository, work tree, or index. A call sets them on
 * purpose through `GitCallOptions.env` (the launch snapshot sets
 * `GIT_INDEX_FILE` to its private index copy).
 *
 * This module must not import Pi packages: the detached verifier supervisor
 * loads it.
 */

const INHERITED_LOCATION_VARS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"] as const;

/** Global options before every subcommand. `-c` settings of a call come after them and win. */
const BASE_ARGS = ["--no-pager", "-c", "color.ui=never"] as const;

export interface GitCallOptions {
	/** Environment entries for this call only, on top of the cleaned inherited environment. */
	env?: Readonly<Record<string, string>>;
	/** Text written to Git's standard input, for `--stdin` subcommands. */
	input?: string;
}

export interface GitOutcome {
	/** Exit status; null when a signal ended the process. */
	status: number | null;
	stdout: string;
	stderr: string;
}

export class GitError extends Error {
	readonly cwd: string;
	readonly args: readonly string[];
	/** Exit status; null when Git did not start or a signal ended it. */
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

function cleanedEnvironment(extra: Readonly<Record<string, string>> | undefined): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };

	for (const key of INHERITED_LOCATION_VARS) delete env[key];

	return extra ? { ...env, ...extra } : env;
}

function describeStartFailure(error: Error): string {
	return "code" in error && error.code === "ENOENT" ? "git executable not found on PATH" : error.message;
}

/**
 * Run one Git command and report its outcome without judging the exit status.
 * Rejects with a `GitError` only when Git could not start.
 */
export function runGit(cwd: string, args: readonly string[], options: GitCallOptions = {}): Promise<GitOutcome> {
	return new Promise((resolve, reject) => {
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
			// Git may exit before it reads its input (an error it reports on stderr); the
			// broken pipe on our side is then noise, and `close` carries the real outcome.
			if (!("code" in error && error.code === "EPIPE")) reject(error);
		});
		child.stdin.end(options.input ?? "");
	});
}

/** Git's stderr, or its stdout when stderr is empty, for an error message. */
function failureDetail(outcome: GitOutcome): string {
	const detail = outcome.stderr.trim() || outcome.stdout.trim();

	return detail ? `: ${detail}` : "";
}

/** Run one Git command that must succeed; returns its stdout. Rejects with a `GitError` that names the command, the folder, and Git's stderr. */
export async function git(cwd: string, args: readonly string[], options: GitCallOptions = {}): Promise<string> {
	const outcome = await runGit(cwd, args, options);

	if (outcome.status !== 0) {
		const ending = outcome.status === null ? "was ended by a signal" : `failed (exit ${outcome.status})`;

		throw new GitError(
			`git ${args.join(" ")} ${ending} in ${cwd}${failureDetail(outcome)}`,
			cwd,
			args,
			outcome.status,
			outcome.stderr,
		);
	}

	return outcome.stdout;
}

/** A one-record answer (such as `rev-parse`) without its final newline. Newlines inside it, legal in paths, survive. */
export function stripFinalNewline(output: string): string {
	return output.endsWith("\n") ? output.slice(0, -1) : output;
}

/** Split NUL-terminated output (`-z`) into its records, dropping the empty record after the final NUL. */
export function splitNul(output: string): string[] {
	const records = output.split("\0");

	if (records.at(-1) === "") records.pop();

	return records;
}

/** The commit `refs/heads/<branch>` points at, or null when the branch does not exist. */
export async function readBranchTip(cwd: string, branch: string): Promise<string | null> {
	const args = ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`];
	const outcome = await runGit(cwd, args);

	if (outcome.status === 0) return outcome.stdout.trim();

	// Exit 1 without output is `rev-parse --verify --quiet`'s answer for a missing ref.
	if (outcome.status === 1 && outcome.stdout === "") return null;

	throw new GitError(
		`git ${args.join(" ")} failed (exit ${outcome.status}) in ${cwd}: ${outcome.stderr.trim()}`,
		cwd,
		args,
		outcome.status,
		outcome.stderr,
	);
}
