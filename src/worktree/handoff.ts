import { GitError, git, runGit, stripFinalNewline } from "./git.ts";

export interface HandoffInput {
	parentRoot: string;
	branch: string;
	snapshotCommit: string;
	captureCommit: string;
	previousCaptureCommit: string | null;
	rescue: { branch: string; keptFolder: string } | null;
	priorHandoffWithChanges: boolean;
}

export interface Handoff {
	text: string;
	hasChanges: boolean;
	mayDeleteBranch: boolean;
}

const NEUTRAL_DIFF_OPTIONS = [
	"--no-ext-diff",
	"--no-textconv",
	"--no-color",
	"--no-relative",
	"--ignore-submodules=none",
];

const PATCH_OPTIONS =
	"--no-ext-diff --no-textconv --no-color --no-relative --submodule=short -U3 --src-prefix=a/ --dst-prefix=b/ --binary";

const APPLY_OPTIONS = "--whitespace=nowarn --no-ignore-whitespace";

const STAT_WIDTH = 120;

const FULL_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const DIFF_QUIET_DIFFERS = 1;

export function quoteForShell(word: string) {
	return `'${word.replaceAll("'", "'\\''")}'`;
}

function requireObjectId(label: string, value: string) {
	if (!FULL_OBJECT_ID.test(value)) {
		throw new TypeError(`renderHandoff needs the ${label} as a full commit id, got ${JSON.stringify(value)}`);
	}
}

function integrationCommand(root: string, from: string, to: string) {
	const anchor = `git -C ${quoteForShell(root)}`;

	return `${anchor} diff ${PATCH_OPTIONS} ${from} ${to} | ${anchor} apply ${APPLY_OPTIONS}`;
}

interface Range {
	from: string;
	to: string;
	stat: string | null;
}

async function describeRange(root: string, from: string, to: string) {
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

function statBlock(stat: string) {
	return `\`\`\`text\n${stat}\n\`\`\``;
}

const COMMAND_FENCE = "```sh\n";

function commandBlock(root: string, range: Range) {
	return `${COMMAND_FENCE}${integrationCommand(root, range.from, range.to)}\n\`\`\``;
}

function notes(branch: string) {
	return [
		"Notes:",
		"- An integration command applies nothing when a hunk conflicts or an added path already exists. After any failure, check `git status` in the parent checkout before you retry.",
		`- Keep the branch until the integration is verified. \`git branch -D ${branch}\` after integration also ends the ability to resume this child.`,
		"- Do not push the branch: it contains the parent's uncommitted files from launch.",
	].join("\n");
}

const PARENT_CHECKOUT_REACH =
	"These changes are not in the parent checkout yet: they reach it only when you, or an agent that does not work in its own worktree, run a command above. A new subagent launched in its own worktree starts with the parent checkout’s files at launch. Wait for the command to finish before launching a subagent that needs these changes. Applying them does not update other existing worktrees.";

function facts(lines: readonly (readonly [string, string])[]) {
	return lines.map(([label, value]) => `- ${label}: \`${value}\``).join("\n");
}

function firstRunSections(root: string, own: Range) {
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

function resumedRunSections(root: string, whole: Range, own: Range) {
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

function rescueSections(input: HandoffInput, rescue: { branch: string; keptFolder: string }, own: Range) {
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

export async function renderHandoff(input: HandoffInput) {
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

	const reach = sections.some((section) => section.startsWith(COMMAND_FENCE)) ? [PARENT_CHECKOUT_REACH] : [];
	const text = [header, facts(commitFacts), ...sections, ...reach, notes(input.branch)].join("\n\n");

	return { text, hasChanges, mayDeleteBranch: !input.priorHandoffWithChanges && !hasChanges } satisfies Handoff;
}
