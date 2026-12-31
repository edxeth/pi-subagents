import { git, gitFailure, quoteForShell, runGit, stripFinalNewline } from "./git.ts";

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

const NOT_AN_ANCESTOR = 1;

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
	hasCommand: boolean;
}

async function isAncestor(root: string, ancestor: string, commit: string) {
	const args = ["merge-base", "--is-ancestor", ancestor, commit];
	const outcome = await runGit(root, args);

	if (outcome.status === 0) return true;

	if (outcome.status === NOT_AN_ANCESTOR) return false;

	throw gitFailure(root, args, outcome);
}

async function readDiffstat(root: string, from: string, to: string) {
	const args = ["diff", "--quiet", ...NEUTRAL_DIFF_OPTIONS, from, to];
	const outcome = await runGit(root, args);

	if (outcome.status === 0) return null;

	if (outcome.status !== DIFF_QUIET_DIFFERS) throw gitFailure(root, args, outcome);

	const stat = await git(root, ["diff", `--stat=${STAT_WIDTH}`, ...NEUTRAL_DIFF_OPTIONS, from, to]);

	return stripFinalNewline(stat);
}

// WARNING: a diff is the child's work only when `to` descends from `from`. After a reset it also undoes what `from` holds, such as the parent's uncommitted files, and applies without a conflict.
async function describeRange(root: string, from: string, to: string) {
	const stat = await readDiffstat(root, from, to);

	return { from, to, stat, hasCommand: stat !== null && (await isAncestor(root, from, to)) } satisfies Range;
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

function withheldSections(start: "launch snapshot" | "previous capture", stat: string) {
	return [
		`The child changed the history of its branch: the capture commit no longer descends from the ${start}, for example after \`git reset\` or a rebase. Differences from the ${start} to the capture commit:`,
		statBlock(stat),
		`There is no integration command for these differences: they can undo work that the child never touched, such as the parent's uncommitted files from launch. Do not apply this diff. Inspect the commits on the child branch, and take only the changes you want by hand.`,
	];
}

function firstRunSections(root: string, own: Range) {
	if (own.stat === null) {
		return ["No changes: this run changed nothing since the launch snapshot, so there is nothing to integrate."];
	}

	if (!own.hasCommand) return withheldSections("launch snapshot", own.stat);

	return [
		"Changes from the launch snapshot to the capture commit:",
		statBlock(own.stat),
		"To integrate them into the parent checkout, run this command exactly as written (it works from any folder):",
		commandBlock(root, own),
	];
}

function ownRunSections(root: string, own: Range) {
	if (own.stat === null) {
		return [
			"No changes in this run: the capture commit holds the same files as the previous capture, so there is nothing new to integrate.",
		];
	}

	if (!own.hasCommand) return withheldSections("previous capture", own.stat);

	return [
		"This run, from the previous capture to the capture commit. Run this command when the parent checkout already holds the earlier handoffs' changes:",
		statBlock(own.stat),
		commandBlock(root, own),
	];
}

function allRunsSections(root: string, whole: Range, own: Range) {
	if (whole.stat === null) {
		const reverted = own.stat === null ? "" : " (this run reverted the earlier runs' work)";

		return [`All runs: no changes since the launch snapshot${reverted}.`];
	}

	if (!whole.hasCommand) return withheldSections("launch snapshot", whole.stat);

	const intro =
		own.stat === null
			? "All runs, from the launch snapshot to the capture commit. Run this command only when the parent checkout holds none of the earlier handoffs' changes; when it holds them, there is nothing to integrate:"
			: "All runs, from the launch snapshot to the capture commit. Run this command when the parent checkout holds none of the earlier handoffs' changes:";

	return [intro, statBlock(whole.stat), commandBlock(root, whole)];
}

function commandUsage(whole: Range, own: Range) {
	if (whole.hasCommand && own.hasCommand) {
		return ["Run each command exactly as written (it works from any folder), and run only one of them."];
	}

	if (!whole.hasCommand && !own.hasCommand) return [];

	const usage = "Run the command exactly as written (it works from any folder).";
	const otherRangeWithheld = whole.stat !== null && own.stat !== null;

	return otherRangeWithheld
		? [
				`${usage} Run it only in the case it names; in any other case no command fits, so take the changes you want by hand.`,
			]
		: [usage];
}

function resumedRunSections(root: string, whole: Range, own: Range) {
	return [...allRunsSections(root, whole, own), ...ownRunSections(root, own), ...commandUsage(whole, own)];
}

function rescueSections(input: HandoffInput, rescue: { branch: string; keptFolder: string }, stat: string | null) {
	const lastCapture =
		input.previousCaptureCommit === null
			? `\`${input.snapshotCommit}\`, the launch snapshot`
			: `\`${input.previousCaptureCommit}\``;

	const changes =
		stat === null
			? ["No changes from the last capture on the child branch to the rescue commit."]
			: ["Changes from the last capture on the child branch to the rescue commit:", statBlock(stat)];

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
	const ownStart = input.previousCaptureCommit ?? input.snapshotCommit;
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
	let hasChanges: boolean;
	let branchHoldsWork = true;

	if (input.rescue) {
		const stat = await readDiffstat(root, ownStart, input.captureCommit);
		sections = rescueSections(input, input.rescue, stat);
		hasChanges = stat !== null;
	} else {
		const own = await describeRange(root, ownStart, input.captureCommit);

		const whole =
			input.previousCaptureCommit === null ? own : await describeRange(root, input.snapshotCommit, input.captureCommit);

		sections =
			input.previousCaptureCommit === null ? firstRunSections(root, own) : resumedRunSections(root, whole, own);
		hasChanges = own.stat !== null;
		branchHoldsWork = hasChanges || whole.stat !== null;
	}

	const reach = sections.some((section) => section.startsWith(COMMAND_FENCE)) ? [PARENT_CHECKOUT_REACH] : [];
	const text = [header, facts(commitFacts), ...sections, ...reach, notes(input.branch)].join("\n\n");

	return { text, hasChanges, mayDeleteBranch: !input.priorHandoffWithChanges && !branchHoldsWork } satisfies Handoff;
}
