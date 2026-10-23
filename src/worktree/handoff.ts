import { GitError, git, runGit, stripFinalNewline } from "./git.ts";

/**
 * The handoff block a parent receives after a worktree child's run (plan
 * decision 4): what the child branch holds and the exact command that
 * integrates it into the parent checkout. pi-subagents never runs that
 * command itself (decision 3). No Pi imports: the detached verifier
 * supervisor loads this module.
 */

export interface HandoffInput {
	/** Top-level folder of the parent checkout (real path), the `<root>` of the anchored command. */
	parentRoot: string;
	/** The child branch, e.g. `pi-subagents/<agent>/<child id>`. */
	branch: string;
	/** The launch snapshot commit (first commit of the child branch's work). */
	snapshotCommit: string;
	/** The capture commit of this run on the child branch; for a rescue, the rescue commit. */
	captureCommit: string;
	/** The last capture commit on the child branch before this run; null on a first run. */
	previousCaptureCommit: string | null;
	/** Set when this run's capture went to a rescue branch (decision 9): the folder was kept. */
	rescue: { branch: string; keptFolder: string } | null;
	/** Whether an earlier run of this child already delivered a handoff with changes (from the worktree sidecar). */
	priorHandoffWithChanges: boolean;
}

export interface Handoff {
	/** The block appended after the child's report. */
	text: string;
	/** The run's own range is non-empty (decision 4: "no changes" means it is empty). */
	hasChanges: boolean;
	/** The branch may be deleted: no handoff with changes was ever delivered for the child (this run included). */
	mayDeleteBranch: boolean;
}

/**
 * Diff options that neutralize user settings: external diff drivers,
 * textconv filters, color, and `diff.relative`. `--ignore-submodules=none`
 * keeps `diff.ignoreSubmodules` from hiding a gitlink change from the stat
 * and the emptiness check.
 */
const NEUTRAL_DIFF_OPTIONS = [
	"--no-ext-diff",
	"--no-textconv",
	"--no-color",
	"--no-relative",
	"--ignore-submodules=none",
];

/**
 * The patch half of the integration command, fixed by decision 4: full
 * context and fixed prefixes, whatever `diff.context`, `diff.submodule`,
 * `diff.noprefix`, or `diff.mnemonicPrefix` say, and binary data in the patch.
 */
const PATCH_OPTIONS =
	"--no-ext-diff --no-textconv --no-color --no-relative --submodule=short -U3 --src-prefix=a/ --dst-prefix=b/ --binary";

/** The apply half: no whitespace fixing (`apply.whitespace`) and exact context matching (`apply.ignoreWhitespace`). */
const APPLY_OPTIONS = "--whitespace=nowarn --no-ignore-whitespace";

/** A fixed diffstat width: without it Git sizes the stat from `COLUMNS` or 80 columns and shortens long paths. */
const STAT_WIDTH = 120;

/** A full SHA-1 or SHA-256 object id: the only commit spelling that may enter the shell command text. */
const FULL_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** `git diff --quiet` exits 1 when the range differs; anything else but 0 is a failure. */
const DIFF_QUIET_DIFFERS = 1;

/** Quote a word for a POSIX shell: single quotes, with each embedded single quote written as `'\''`. */
function quoteForShell(word: string): string {
	return `'${word.replaceAll("'", "'\\''")}'`;
}

function requireObjectId(label: string, value: string): void {
	if (!FULL_OBJECT_ID.test(value)) {
		throw new TypeError(`renderHandoff needs the ${label} as a full commit id, got ${JSON.stringify(value)}`);
	}
}

/** The anchored integration command for `from..to` (decision 4); it works from any folder. */
function integrationCommand(root: string, from: string, to: string): string {
	const anchor = `git -C ${quoteForShell(root)}`;

	return `${anchor} diff ${PATCH_OPTIONS} ${from} ${to} | ${anchor} apply ${APPLY_OPTIONS}`;
}

interface Range {
	from: string;
	to: string;
	/** Git's diffstat of the range; null when the range is empty. */
	stat: string | null;
}

async function describeRange(root: string, from: string, to: string): Promise<Range> {
	const args = ["diff", "--quiet", ...NEUTRAL_DIFF_OPTIONS, from, to];
	const outcome = await runGit(root, args);

	if (outcome.status === 0) return { from, to, stat: null };

	if (outcome.status !== DIFF_QUIET_DIFFERS) {
		throw new GitError(
			`git ${args.join(" ")} ${outcome.status === null ? "was ended by a signal" : `failed (exit ${outcome.status})`} in ${root}: ${outcome.stderr.trim()}`,
			root,
			args,
			outcome.status,
			outcome.stderr,
		);
	}

	const stat = await git(root, ["diff", `--stat=${STAT_WIDTH}`, ...NEUTRAL_DIFF_OPTIONS, from, to]);

	return { from, to, stat: stripFinalNewline(stat) };
}

function statBlock(stat: string): string {
	return `\`\`\`text\n${stat}\n\`\`\``;
}

function commandBlock(root: string, range: Range): string {
	return `\`\`\`sh\n${integrationCommand(root, range.from, range.to)}\n\`\`\``;
}

/** The decision 4 notes, in every block. */
function notes(branch: string): string {
	return [
		"Notes:",
		"- An integration command applies nothing when a hunk conflicts or an added path already exists. After any failure, check `git status` in the parent checkout before you retry.",
		`- Keep the branch until the integration is verified. \`git branch -D ${branch}\` after integration also ends the ability to resume this child.`,
		"- Do not push the branch: it contains the parent's uncommitted files from launch.",
	].join("\n");
}

function facts(lines: readonly (readonly [string, string])[]): string {
	return lines.map(([label, value]) => `- ${label}: \`${value}\``).join("\n");
}

/** The sections of a first run: one range, from the launch snapshot. */
function firstRunSections(root: string, own: Range): string[] {
	if (own.stat === null) {
		return ["No changes: this run changed nothing since the launch snapshot, so there is nothing to integrate."];
	}

	return [
		"Changes from the launch snapshot to the capture commit:",
		statBlock(own.stat),
		"To integrate them into the parent checkout, run this command exactly as written (it works from any folder):",
		commandBlock(root, own),
	];
}

/**
 * The sections of a resumed run: the whole range from the launch snapshot,
 * whenever it is non-empty, and the run's own range from the previous capture.
 * The whole range keeps its command also when the own range is empty, so a
 * parent that never integrated the earlier handoffs can integrate from this block.
 */
function resumedRunSections(root: string, whole: Range, own: Range): string[] {
	const ownSections =
		own.stat === null
			? [
					"No changes in this run: the capture commit holds the same files as the previous capture, so there is nothing new to integrate.",
				]
			: [
					"This run, from the previous capture to the capture commit. Run this command when the parent checkout already holds the earlier handoffs' changes:",
					statBlock(own.stat),
					commandBlock(root, own),
				];

	if (whole.stat === null) {
		const reverted = own.stat === null ? "" : " (this run reverted the earlier runs' work)";

		const usage = own.stat === null ? [] : ["Run the command exactly as written (it works from any folder)."];

		return [`All runs: no changes since the launch snapshot${reverted}.`, ...ownSections, ...usage];
	}

	const wholeIntro =
		own.stat === null
			? "All runs, from the launch snapshot to the capture commit. Run this command only when the parent checkout holds none of the earlier handoffs' changes; when it holds them, there is nothing to integrate:"
			: "All runs, from the launch snapshot to the capture commit. Run this command when the parent checkout holds none of the earlier handoffs' changes:";

	const usage =
		own.stat === null
			? "Run the command exactly as written (it works from any folder)."
			: "Run each command exactly as written (it works from any folder), and run only one of them.";

	return [wholeIntro, statBlock(whole.stat), commandBlock(root, whole), ...ownSections, usage];
}

/** The sections of a rescue capture: no command, because the work left the child branch. */
function rescueSections(input: HandoffInput, rescue: { branch: string; keptFolder: string }, own: Range): string[] {
	const lastCapture =
		input.previousCaptureCommit === null
			? `\`${input.snapshotCommit}\`, the launch snapshot`
			: `\`${input.previousCaptureCommit}\``;

	const changes =
		own.stat === null
			? ["No changes from the last capture on the child branch to the rescue commit."]
			: ["Changes from the last capture on the child branch to the rescue commit:", statBlock(own.stat)];

	return [
		`The child left its branch: at capture, its worktree was not on \`${input.branch}\`. The work was saved on the rescue branch \`${rescue.branch}\`, the child branch did not move, and the folder was kept: \`${rescue.keptFolder}\`.`,
		...changes,
		"There is no integration command for a rescue: inspect the rescue branch and the kept folder before you integrate anything from them. The rescue commit can include commits made on the branch the child switched to.",
		`The next run's own range starts at the last capture on the child branch (${lastCapture}), not at the rescue commit.`,
	];
}

/**
 * Render the handoff block of one run. Reads the ranges from the parent
 * checkout with `git diff`; moves no ref and writes no file.
 */
export async function renderHandoff(input: HandoffInput): Promise<Handoff> {
	requireObjectId("launch snapshot", input.snapshotCommit);
	requireObjectId("capture commit", input.captureCommit);

	if (input.previousCaptureCommit !== null) requireObjectId("previous capture commit", input.previousCaptureCommit);

	const root = input.parentRoot;
	const own = await describeRange(root, input.previousCaptureCommit ?? input.snapshotCommit, input.captureCommit);
	const hasChanges = own.stat !== null;
	const header = input.rescue ? "## Worktree handoff: rescue" : "## Worktree handoff";

	const commitFacts: [string, string][] = [
		["Child branch", input.branch],
		["Launch snapshot", input.snapshotCommit],
	];

	if (input.previousCaptureCommit !== null) {
		commitFacts.push([
			input.rescue ? "Last capture on the child branch" : "Previous capture",
			input.previousCaptureCommit,
		]);
	}

	commitFacts.push([input.rescue ? "Rescue commit" : "Capture commit", input.captureCommit]);
	let sections: string[];

	if (input.rescue) sections = rescueSections(input, input.rescue, own);
	else if (input.previousCaptureCommit === null) sections = firstRunSections(root, own);
	else sections = resumedRunSections(root, await describeRange(root, input.snapshotCommit, input.captureCommit), own);

	const text = [header, facts(commitFacts), ...sections, notes(input.branch)].join("\n\n");

	return { text, hasChanges, mayDeleteBranch: !input.priorHandoffWithChanges && !hasChanges };
}
