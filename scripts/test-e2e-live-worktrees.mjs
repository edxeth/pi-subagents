#!/usr/bin/env node
/**
 * Live test: child worktrees with real pi -p parents.
 *
 * Every case builds a private config root with setup(), a fixture Git
 * repository with uncommitted parent changes (staged, unstaged, untracked) and
 * a space in its path, and temporary agents: wt-editor (worktree: true),
 * wt-integrator (worktree: false, runs handoff commands), and wt-sleeper
 * (worktree: true, stalled by a fixture extension). The parent is
 * pi -p --no-extensions -e <checkout>/src/index.ts --session-dir <temp>,
 * started in the fixture repository.
 *
 * Cases (PI_SUBAGENT_LIVE_WORKTREE_CASES, comma-separated; default all):
 *   background  a background worktree child edits a file; the parent gets the
 *               handoff, the branch exists, the parent checkout is unchanged;
 *               a second turn integrates through wt-integrator
 *   resume      resumes the background child (runs "background" first); the
 *               handoff reports the whole range and the run's own range
 *   parallel    two children edit different files at once; both handoffs
 *               integrate, the second on top of the first
 *   sweep       the parent is SIGKILLed while a stalled worktree child runs;
 *               after the child ends, a new top-level session (RPC mode, so the
 *               notice is visible) sweeps it: notice, folder gone, branch kept
 *   guard       a child told to edit a parent-checkout path is blocked and
 *               uses its worktree path
 *   lost-track  a process outside the child keeps writing into an ignored
 *               folder of the worktree, so Git drops the registration while
 *               the removal fails; the result names it, and after the writer
 *               stops, a new top-level session deletes the folder and the
 *               empty repository folder and keeps the branch
 *
 * Each case prints a JSON summary with the session paths, the handoff text,
 * the Git state, and a parent/child classification. With
 * PI_SUBAGENT_LIVE_EVIDENCE_DIR set, sessions, trace log, and summaries are
 * copied there before the temp root is removed.
 *
 * Usage: PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking] npm run test:e2e-live-worktrees
 */

import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import {
	buildRootPiEnv,
	getToolResults,
	getUserText,
	listJsonlFiles,
	parseJsonl,
	setup,
	writeAgent,
} from "./live-test-common.mjs";
import { LIVE_PI_RUN_TIMEOUT_MS, requireLiveTestModel, splitLiveTestModel } from "./live-test-config.mjs";
import { pollUntil, sleep } from "./live-test-poll.mjs";
import { createRootTeardown, stopProcessGroup } from "./live-test-teardown.mjs";
import {
	branchExists,
	childSummary,
	createFixtureRepo,
	git,
	GIT_ISOLATION_ENV,
	gitEvidence,
	HANDOFF_HEADER,
	launchMetadata,
	launchMetadataOf,
	messageText,
	parentState,
	parseHandoff,
	recordsRoot,
	sameState,
	showFile,
	toolCalls,
} from "./live-worktree-fixture.mjs";

/** The `pi` this script runs: PI_E2E_PI_BIN, else the `pi` on PATH. */
const piBin = process.env.PI_E2E_PI_BIN ?? "pi";

const CASES_ENV = "PI_SUBAGENT_LIVE_WORKTREE_CASES";

const EVIDENCE_ENV = "PI_SUBAGENT_LIVE_EVIDENCE_DIR";

const ALL_CASES = ["background", "resume", "parallel", "sweep", "guard", "lost-track"];

/** How long the fixture extension holds the sleeper child before its model turn. */
const SLEEPER_STALL_MS = 45_000;

/** Upper bound for the stalled child to finish after the parent was killed. */
const SLEEPER_FINISH_TIMEOUT_MS = 5 * 60_000;

/** Upper bound for the sweep notice of the new top-level session. */
const SWEEP_NOTICE_TIMEOUT_MS = 90_000;

/** Upper bound for the sleeper to reach session_start and write child.json. */
const SLEEPER_START_TIMEOUT_MS = 120_000;

const repoRoot = resolve(import.meta.dirname, "..");

const extensionSource = join(repoRoot, "src", "index.ts");

const NO_PARENT_WORK =
	"Do not read, edit, or write files yourself and do not use bash yourself: the subagents do all file and Git work.";

function selectedCases() {
	const raw = process.env[CASES_ENV]?.trim();

	if (!raw) return ALL_CASES;
	const cases = raw.split(",").map((name) => name.trim());
	const unknown = cases.filter((name) => !ALL_CASES.includes(name));

	if (unknown.length > 0) {
		throw new Error(`${CASES_ENV} names unknown cases ${unknown.join(", ")}; known: ${ALL_CASES.join(", ")}`);
	}

	return cases;
}

function writeAgents(ctx) {
	const { model, thinking } = splitLiveTestModel(ctx.model);

	const common = {
		model,
		thinking,
		mode: "background",
		async: "false",
		"auto-exit": "true",
		spawning: "false",
		"no-context-files": "true",
	};

	writeAgent(
		ctx.agentsDir,
		"wt-editor",
		{
			name: "wt-editor",
			description: "Live worktree child that edits files as its task says.",
			...common,
			worktree: "true",
			tools: "read, edit, write, bash",
		},
		[
			"You are a live-test editing child. Do exactly what your task says with the read, edit, write, or bash tools.",
			"Work in your current working directory unless the task names a path.",
			"Do not create, switch, commit, or push Git branches.",
			"When done, reply with one line that starts with WT_CHILD_DONE and names the files you changed.",
		].join("\n"),
	);

	writeAgent(
		ctx.agentsDir,
		"wt-integrator",
		{
			name: "wt-integrator",
			description: "Live integration child that runs handoff commands in the parent checkout.",
			...common,
			worktree: "false",
			tools: "bash",
		},
		[
			"You are a live-test integration child. Your task contains one shell command (a git diff piped into git apply).",
			"Run it with the bash tool exactly as written: do not change, re-quote, or split it.",
			"Then run git status --short in the folder that the command names after git -C.",
			"Reply with one line: WT_INTEGRATED exit=<exit code of the command>.",
		].join("\n"),
	);

	writeAgent(
		ctx.agentsDir,
		"wt-sleeper",
		{
			name: "wt-sleeper",
			description: "Live worktree child that a fixture extension stalls before its turn.",
			...common,
			worktree: "true",
			"parent-close-policy": "continue",
			tools: "read, edit, write, bash",
		},
		[
			"You are a live-test editing child. Do exactly what your task says with the read, edit, or write tools.",
			"Work in your current working directory. Do not create, switch, commit, or push Git branches.",
			"When done, reply with one line that starts with WT_CHILD_DONE.",
		].join("\n"),
	);

	// Children auto-load <agent dir>/extensions/*; only the sleeper is stalled,
	// so no model is asked to wait (scripts/AGENTS.md: models do not reliably sleep).
	writeFileSync(
		join(ctx.extensionsDir, "wt-stall.ts"),
		`import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.on("before_agent_start", async (_event, ctx) => {
    if (process.env.PI_SUBAGENT_AGENT !== "wt-sleeper") return;
    await new Promise<void>((done) => {
      const timer = setTimeout(done, ${SLEEPER_STALL_MS});
      ctx.signal?.addEventListener("abort", () => { clearTimeout(timer); done(); });
    });
  });
}
`,
		"utf8",
	);
}

/**
 * A private root for one case. Its teardown exists from the moment setup()
 * copied the credentials, so a failing fixture step still removes them.
 */
async function makeContext(label) {
	const ctx = setup(`wt-${label}`);
	ctx.teardown = createRootTeardown({
		tmpRoot: ctx.tmpRoot,
		configDir: ctx.configDir,
		removeRoot: () => ctx.cleanup(),
	});

	try {
		ctx.repo = createFixtureRepo(ctx.tmpRoot);
		ctx.trace = join(ctx.tmpRoot, "subagent-trace.log");
		writeAgents(ctx);
	} catch (error) {
		const failures = await ctx.teardown.run();
		throw new Error(`preparing the ${label} context failed: ${error.message}; teardown: ${JSON.stringify(failures)}`, {
			cause: error,
		});
	}

	return ctx;
}

/**
 * The root-session environment: the private config root, a worktree folder
 * under the temporary root (a user's PI_SUBAGENT_WORKTREE_DIR must not move
 * live-test worktrees out of it), and Git without user or system configuration.
 */
function parentEnv(ctx) {
	return buildRootPiEnv(ctx.configDir, process.env, {
		PI_SUBAGENT_TRACE_LOG: ctx.trace,
		PI_SUBAGENT_WORKTREE_DIR: join(ctx.tmpRoot, "worktrees"),
		...GIT_ISOLATION_ENV,
		...ctx.extraEnv,
	});
}

function parentArgs(ctx, extra) {
	return ["--model", ctx.model, "--no-extensions", "-e", extensionSource, "--session-dir", ctx.sessionDir, ...extra];
}

/** Signal a process group; a group that is already gone is the outcome the caller wants. */
function killGroup(pid, signal) {
	// A missing pid would make -pid signal this runner's own group.
	if (!Number.isInteger(pid) || pid <= 0) throw new Error(`killGroup needs a positive process id, got ${pid}`);

	try {
		process.kill(-pid, signal);
	} catch (error) {
		if (error.code !== "ESRCH") throw error;
	}
}

/**
 * Run one pi -p parent turn in the fixture repository. session continues an
 * earlier parent session file. The parent runs in its own process group, as a
 * shell job does, so a hard kill of the group ends it.
 */
function runParent(ctx, prompt, { session, onSpawn } = {}) {
	const args = parentArgs(ctx, [...(session ? ["--session", session] : []), "-p", prompt]);

	return new Promise((done) => {
		const child = spawn(piBin, args, {
			cwd: ctx.repo,
			env: parentEnv(ctx),
			stdio: ["ignore", "pipe", "pipe"],
			detached: true,
		});

		ctx.teardown.trackGroup(child.pid);
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => (stdout += chunk));
		child.stderr.on("data", (chunk) => (stderr += chunk));

		const timer = setTimeout(() => killGroup(child.pid, "SIGKILL"), LIVE_PI_RUN_TIMEOUT_MS);

		child.on("close", (code, signal) => {
			clearTimeout(timer);
			done({ code, signal, stdout, stderr, pid: child.pid });
		});

		onSpawn?.(child);
	});
}

function findParentSession(ctx, marker) {
	for (const file of listJsonlFiles(ctx.sessionDir)) {
		const events = parseJsonl(file);

		if (getUserText(events).includes(marker) && !launchMetadataOf(events)) return { file, events };
	}

	return null;
}

function reloadSession(session) {
	return { file: session.file, events: parseJsonl(session.file) };
}

function toolResultTexts(events, toolName) {
	return getToolResults(events, toolName).map((message) => ({
		text: messageText(message),
		details: message.details ?? {},
		isError: message.isError === true,
	}));
}

const SUBAGENT_TOOL_NAMES = new Set(["subagent", "subagent_resume", "subagent_wait", "subagent_join", "subagents"]);

/** Parent tool calls that are not subagent tools: evidence of the parent doing the child's work. */
function parentOwnWork(events) {
	return toolCalls(events).filter((call) => !SUBAGENT_TOOL_NAMES.has(call.name));
}

class CaseFailure extends Error {}

function check(failures, condition, message) {
	if (!condition) failures.push(message);
}

/**
 * Parent/child outcome (the classification in scripts/AGENTS.md): a parent
 * that did file work itself is duplicate; a child that did not produce the
 * requested change is auxiliary; otherwise clean_yield.
 */
function classify(parentEvents, childDidWork) {
	if (parentOwnWork(parentEvents).length > 0) return "duplicate";

	return childDidWork ? "clean_yield" : "auxiliary";
}

function saveEvidence(ctx, caseName, summary) {
	const root = process.env[EVIDENCE_ENV]?.trim();

	if (!root) return null;
	const target = join(root, `${caseName}-${ctx.model.replaceAll(/[^A-Za-z0-9.-]+/g, "_")}`);
	mkdirSync(target, { recursive: true });
	cpSync(ctx.sessionDir, join(target, "sessions"), { recursive: true });

	if (existsSync(ctx.trace)) cpSync(ctx.trace, join(target, "subagent-trace.log"));
	writeFileSync(join(target, "git-log.txt"), git(ctx.repo, ["log", "--all", "--graph", "--stat", "--no-color"]));
	// Session paths in the summary point into the temp root; the copy under sessions/ keeps the same layout.
	writeFileSync(join(target, "summary.json"), `${JSON.stringify({ ...summary, tmpRoot: ctx.tmpRoot }, null, 2)}\n`);

	return target;
}

function finishCase(ctx, caseName, summary, failures) {
	summary.failures = failures;
	summary.evidenceDir = saveEvidence(ctx, caseName, summary);
	console.log(JSON.stringify({ case: caseName, model: ctx.model, ...summary }, null, 2));

	if (failures.length > 0) throw new CaseFailure(`${caseName}: ${failures.join("; ")}`);
}

/**
 * The handoff block of one child in a batch result: a batched launch joins
 * every child's report in one text, so the block is the one naming the
 * child's branch (which ends with its child id).
 */
function batchChildText(text, sessionFile) {
	const childId = launchMetadata(sessionFile)?.worktree?.childId;

	if (!childId) return "";

	return (
		text
			.split(HANDOFF_HEADER)
			.slice(1)
			.map((segment) => `${HANDOFF_HEADER}${segment}`)
			.find((segment) => segment.includes(`/${childId}\``)) ?? ""
	);
}

/** One named child's result, from a single launch or from a batched launch (one call with several children). */
function subagentResult(session, name) {
	for (const result of toolResultTexts(session.events, "subagent")) {
		if (result.details?.name === name) return result;
		const child = (result.details?.children ?? []).find((item) => item.name === name);

		if (child) return { text: batchChildText(result.text, child.sessionFile), details: child, isError: result.isError };
	}

	return null;
}

function ranVerbatim(summary, command) {
	if (!summary || !command) return false;

	return summary.toolCalls.some(
		(call) => call.name === "bash" && String(call.arguments?.command ?? "").includes(command),
	);
}

function missingParent(caseName, run) {
	return new CaseFailure(`${caseName}: no parent session; exit ${run.code}; stderr ${run.stderr.slice(-2000)}`);
}

async function launchAndIntegrate(ctx) {
	const failures = [];
	const before = parentState(ctx.repo);
	const marker = "WT_C1_LAUNCH_DONE";

	const run1 = await runParent(
		ctx,
		[
			'Call subagent with name "wt-edit-1", agent "wt-editor", title "Worktree edit", task "Append the line child-edit-1 to the file notes.txt in your current working directory. Change nothing else.".',
			NO_PARENT_WORK,
			`After the tool returns, reply with exactly ${marker} and nothing else.`,
		].join(" "),
	);

	let parent = findParentSession(ctx, marker);

	if (!parent) throw missingParent("background", run1);
	const result = subagentResult(parent, "wt-edit-1");
	check(failures, result !== null, "no subagent result for wt-edit-1");
	const handoff = result ? parseHandoff(result.text) : null;
	check(failures, handoff !== null, "the wt-edit-1 result has no handoff block");
	const childFile = result?.details?.sessionFile ?? null;
	const metadata = childFile ? launchMetadata(childFile) : null;
	const afterChild = parentState(ctx.repo);
	check(failures, sameState(afterChild, before), "the parent checkout changed during the child run");

	if (handoff) {
		check(failures, handoff.commands.length === 1, `expected one integration command, got ${handoff.commands.length}`);
		check(failures, branchExists(ctx.repo, handoff.branch), `branch ${handoff.branch} does not exist`);
		check(
			failures,
			showFile(ctx.repo, handoff.capture, "notes.txt") === "notes-base\nchild-edit-1\n",
			"the capture commit does not hold exactly child-edit-1 in notes.txt",
		);
		check(
			failures,
			showFile(ctx.repo, handoff.snapshot, "parent-wip.txt")?.includes("parent-unstaged-change") &&
				showFile(ctx.repo, handoff.snapshot, "staged.txt")?.includes("parent-staged-change") &&
				showFile(ctx.repo, handoff.snapshot, "untracked-wip.txt") !== null &&
				showFile(ctx.repo, handoff.snapshot, "ignored.log") === null,
			"the launch snapshot does not hold exactly the parent's uncommitted, non-ignored files",
		);
	}

	const worktreePath = metadata?.worktree?.worktreePath ?? null;
	check(failures, worktreePath !== null, "the child launch metadata has no worktree path");
	check(
		failures,
		worktreePath === null || !existsSync(worktreePath),
		`the worktree folder ${worktreePath} still exists`,
	);
	check(
		failures,
		worktreePath === null || !existsSync(dirname(worktreePath)),
		`the repository folder above ${worktreePath} still exists`,
	);
	const gitAfterChild = gitEvidence(ctx.repo);
	const integrateMarker = "WT_C1_INTEGRATE_DONE";

	const run2 = await runParent(
		ctx,
		[
			`The wt-edit-1 subagent result above ends with a "${HANDOFF_HEADER}" block that contains one sh integration command.`,
			'Call subagent with name "wt-integrate-1", agent "wt-integrator", title "Integrate wt-edit-1", and as task that command copied exactly.',
			NO_PARENT_WORK,
			`After the tool returns, reply with exactly ${integrateMarker} and nothing else.`,
		].join(" "),
		{ session: parent.file },
	);

	parent = reloadSession(parent);
	const integration = subagentResult(parent, "wt-integrate-1");
	check(failures, integration !== null, `no subagent result for wt-integrate-1 (exit ${run2.code})`);
	const integratorFile = integration?.details?.sessionFile ?? null;
	const integrator = integratorFile ? childSummary(integratorFile) : null;
	check(
		failures,
		ranVerbatim(integrator, handoff?.commands[0]),
		"the integrator did not run the handoff command verbatim",
	);
	const afterIntegration = parentState(ctx.repo);
	check(
		failures,
		afterIntegration.files["notes.txt"] === "notes-base\nchild-edit-1\n",
		"notes.txt in the parent lacks the integrated change",
	);
	check(failures, afterIntegration.index === before.index, "integration changed the parent's index");

	for (const file of ["parent-wip.txt", "staged.txt", "untracked-wip.txt"]) {
		check(failures, afterIntegration.files[file] === before.files[file], `integration changed the parent's ${file}`);
	}

	check(
		failures,
		/^ M notes\.txt$/m.test(afterIntegration.status),
		"git status of the parent does not show notes.txt modified",
	);
	const childDidWork = handoff !== null && afterIntegration.files["notes.txt"]?.includes("child-edit-1") === true;

	return {
		failures,
		state: { parent, childFile, handoff },
		summary: {
			classification: classify(parent.events, childDidWork),
			parentSessionFile: parent.file,
			parentExitCodes: [run1.code, run2.code],
			parentOwnWork: parentOwnWork(parent.events),
			child: childFile ? childSummary(childFile) : null,
			worktreeMetadata: metadata?.worktree ?? null,
			handoffText: handoff?.block ?? result?.text ?? null,
			parentUnchangedDuringChild: sameState(afterChild, before),
			gitBefore: before.status,
			gitAfterChild,
			integrator,
			gitAfterIntegration: gitEvidence(ctx.repo),
		},
	};
}

async function caseBackground(ctx) {
	const outcome = await launchAndIntegrate(ctx);
	finishCase(ctx, "background", outcome.summary, outcome.failures);

	return outcome.state;
}

/** Run an exact handoff command with --check appended: Git reports whether it would apply and changes nothing. */
function applyCheck(command) {
	try {
		execFileSync("sh", ["-c", `${command} --check`], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, ...GIT_ISOLATION_ENV },
		});

		return { applies: true, stderr: "" };
	} catch (error) {
		return { applies: false, stderr: String(error.stderr ?? error.message).trim() };
	}
}

function checkResumeHandoff(ctx, first, handoff, failures) {
	check(failures, handoff.previous === first.handoff.capture, "Previous capture is not the first run's capture commit");
	check(failures, handoff.snapshot === first.handoff.snapshot, "the launch snapshot changed across the resume");
	check(
		failures,
		handoff.commands.length === 2,
		`expected the whole and own range commands, got ${handoff.commands.length}`,
	);
	check(failures, handoff.block.includes("All runs, from the launch snapshot"), "no whole-range section");
	check(failures, handoff.block.includes("This run, from the previous capture"), "no own-range section");
	const [whole, own] = handoff.commands;
	check(
		failures,
		whole?.includes(`${first.handoff.snapshot} ${handoff.capture}`) === true,
		"the first command is not snapshot..capture",
	);
	check(
		failures,
		own?.includes(`${first.handoff.capture} ${handoff.capture}`) === true,
		"the second command is not previous..capture",
	);
	check(
		failures,
		showFile(ctx.repo, handoff.capture, "notes.txt") === "notes-base\nchild-edit-1\nchild-edit-2\n",
		"the capture does not hold both edits",
	);
	check(failures, branchExists(ctx.repo, handoff.branch), "the child branch is gone after the resume");
	// The parent already holds run 1 (the background case integrated it): only the own range applies.
	const checks = { own: own ? applyCheck(own) : null, whole: whole ? applyCheck(whole) : null };
	check(
		failures,
		checks.own?.applies === true,
		`the own-range command does not apply on top of run 1: ${checks.own?.stderr}`,
	);
	check(
		failures,
		checks.whole?.applies === false,
		"the whole-range command applies although run 1 is already integrated",
	);

	return checks;
}

async function caseResume(ctx, first) {
	const failures = [];
	const marker = "WT_C4_RESUME_DONE";

	const run = await runParent(
		ctx,
		[
			`Call subagent_resume with sessionFile "${first.childFile}" and task "Append the line child-edit-2 to the file notes.txt in your current working directory. Change nothing else.".`,
			NO_PARENT_WORK,
			`After the tool returns, reply with exactly ${marker} and nothing else.`,
		].join(" "),
		{ session: first.parent.file },
	);

	const parent = reloadSession(first.parent);
	const result = toolResultTexts(parent.events, "subagent_resume").at(-1) ?? null;
	check(failures, result !== null, `no subagent_resume result (exit ${run.code})`);
	const handoff = result ? parseHandoff(result.text) : null;
	check(failures, handoff !== null, "the resume result has no handoff block");
	const checks = handoff ? checkResumeHandoff(ctx, first, handoff, failures) : null;

	const childDidWork =
		handoff !== null && showFile(ctx.repo, handoff.capture, "notes.txt")?.includes("child-edit-2") === true;

	finishCase(
		ctx,
		"resume",
		{
			classification: classify(parent.events, childDidWork),
			parentSessionFile: parent.file,
			parentExitCode: run.code,
			parentOwnWork: parentOwnWork(parent.events),
			child: childSummary(first.childFile),
			handoffText: handoff?.block ?? result?.text ?? null,
			applyChecksInParent: checks,
			git: gitEvidence(ctx.repo),
		},
		failures,
	);
}

function sessionSpan(file) {
	if (!file) return { startedAt: null, finalAt: null };
	const events = parseJsonl(file);

	return {
		startedAt: events.find((event) => event.type === "session")?.timestamp ?? null,
		finalAt: events.findLast((event) => event.type === "message")?.timestamp ?? null,
	};
}

async function caseParallel(ctx) {
	const failures = [];
	const before = parentState(ctx.repo);
	const marker = "WT_C3_PARALLEL_DONE";

	const run = await runParent(
		ctx,
		[
			"Launch two subagents at the same time: put both subagent calls in one assistant message.",
			'Call 1: name "wt-par-a", agent "wt-editor", title "Parallel A", task "Create the file alpha.txt in your current working directory with the single line alpha-from-a. Change nothing else.".',
			'Call 2: name "wt-par-b", agent "wt-editor", title "Parallel B", task "Append the line beta-from-b to the file beta.txt in your current working directory. Change nothing else.".',
			`After both return, each result ends with a "${HANDOFF_HEADER}" block with one sh integration command.`,
			'Then integrate them one after the other, A first: call subagent with name "wt-int-a", agent "wt-integrator", and as task the command from the wt-par-a block copied exactly; after it returns, call subagent with name "wt-int-b", agent "wt-integrator", and as task the command from the wt-par-b block copied exactly.',
			NO_PARENT_WORK,
			`After all four tools returned, reply with exactly ${marker} and nothing else.`,
		].join(" "),
	);

	const parent = findParentSession(ctx, marker);

	if (!parent) throw missingParent("parallel", run);
	const children = {};

	for (const name of ["wt-par-a", "wt-par-b", "wt-int-a", "wt-int-b"]) {
		const result = subagentResult(parent, name);
		check(failures, result !== null, `no subagent result for ${name}`);
		const file = result?.details?.sessionFile ?? null;
		children[name] = {
			handoff: result ? parseHandoff(result.text) : null,
			summary: file ? childSummary(file) : null,
			...sessionSpan(file),
		};
	}

	const a = children["wt-par-a"].handoff;
	const b = children["wt-par-b"].handoff;
	check(failures, a !== null && b !== null, "a parallel child result lacks its handoff block");

	if (a && b) {
		check(
			failures,
			a.branch !== b.branch && branchExists(ctx.repo, a.branch) && branchExists(ctx.repo, b.branch),
			"the two child branches do not both exist",
		);
	}

	check(
		failures,
		ranVerbatim(children["wt-int-a"].summary, a?.commands[0]),
		"wt-int-a did not run its handoff command verbatim",
	);
	check(
		failures,
		ranVerbatim(children["wt-int-b"].summary, b?.commands[0]),
		"wt-int-b did not run its handoff command verbatim",
	);
	const after = parentState(ctx.repo);
	check(failures, after.files["alpha.txt"] === "alpha-from-a\n", "alpha.txt was not integrated");
	check(failures, after.files["beta.txt"] === "beta-base\nbeta-from-b\n", "beta.txt was not integrated");
	check(failures, after.index === before.index, "integration changed the parent's index");
	const spanA = children["wt-par-a"];
	const spanB = children["wt-par-b"];

	const overlap = Boolean(
		spanA.startedAt && spanB.startedAt && spanA.startedAt < spanB.finalAt && spanB.startedAt < spanA.finalAt,
	);

	check(
		failures,
		overlap,
		`the two children did not run at the same time: A ${spanA.startedAt}..${spanA.finalAt}, B ${spanB.startedAt}..${spanB.finalAt}`,
	);

	const childDidWork =
		after.files["alpha.txt"] !== undefined && after.files["beta.txt"]?.includes("beta-from-b") === true;

	finishCase(
		ctx,
		"parallel",
		{
			classification: classify(parent.events, childDidWork),
			parentSessionFile: parent.file,
			parentExitCode: run.code,
			parentOwnWork: parentOwnWork(parent.events),
			childrenRanConcurrently: overlap,
			children: Object.fromEntries(
				Object.entries(children).map(([name, child]) => [
					name,
					{
						...child.summary,
						startedAt: child.startedAt,
						finalAt: child.finalAt,
						handoffText: child.handoff?.block ?? null,
					},
				]),
			),
			git: gitEvidence(ctx.repo),
		},
		failures,
	);
}

function recordsFolders(repo) {
	const root = recordsRoot(repo);

	return existsSync(root) ? readdirSync(root).map((name) => join(root, name)) : [];
}

function isAlive(pid) {
	try {
		process.kill(pid, 0);

		return true;
	} catch (error) {
		return error.code !== "ESRCH";
	}
}

/** Start a top-level RPC session in the repository and collect its notify messages until the sweep notice arrives. */
async function collectSweepNotice(ctx) {
	const collected = await new Promise((done) => {
		const child = spawn(piBin, parentArgs(ctx, ["--mode", "rpc"]), {
			cwd: ctx.repo,
			env: parentEnv(ctx),
			stdio: ["pipe", "pipe", "pipe"],
			detached: true,
		});

		ctx.teardown.trackGroup(child.pid);
		const notifies = [];
		let buffer = "";
		let stderr = "";
		let finished = false;
		let timer = null;

		const finish = () => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			done({ notifies, stderr, pid: child.pid });
		};

		timer = setTimeout(finish, SWEEP_NOTICE_TIMEOUT_MS);
		child.stderr.on("data", (chunk) => (stderr += chunk));
		child.stdout.on("data", (chunk) => {
			buffer += chunk;
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";

			for (const line of lines) {
				let event;

				try {
					event = JSON.parse(line);
				} catch {
					continue;
				}

				if (event.type !== "extension_ui_request" || event.method !== "notify") continue;
				notifies.push({ message: event.message, level: event.notifyType });

				if (/leftover/i.test(event.message)) setTimeout(finish, 500);
			}
		});
		child.on("close", finish);
	});

	// Return only once the session's process group is gone (SIGTERM, bounded wait, SIGKILL).
	const stopFailure = await stopProcessGroup(collected.pid, "the sweep RPC session");

	return { ...collected, stopFailure };
}

async function waitForSleeperIdentity(ctx) {
	return pollUntil(
		() => {
			for (const folder of recordsFolders(ctx.repo)) {
				const file = join(folder, "child.json");

				if (existsSync(file)) return { folder, ...JSON.parse(readFileSync(file, "utf8")) };
			}

			return undefined;
		},
		{ timeoutMs: SLEEPER_START_TIMEOUT_MS, intervalMs: 500 },
	);
}

async function caseSweep(ctx) {
	const failures = [];
	const marker = "WT_C5_SWEEP_NEVER_REPLIED";
	let parentPid = null;

	const runPromise = runParent(
		ctx,
		[
			'Call subagent with name "wt-sleep-1", agent "wt-sleeper", title "Sleeper edit", task "Append the line sleeper-edit to the file notes.txt in your current working directory. Change nothing else.".',
			NO_PARENT_WORK,
			`After the tool returns, reply with exactly ${marker} and nothing else.`,
		].join(" "),
		{ onSpawn: (child) => (parentPid = child.pid) },
	);

	// The child writes child.json in session_start; the fixture stall then holds it before its model turn.
	const identity = await waitForSleeperIdentity(ctx);

	if (!identity) {
		killGroup(parentPid, "SIGKILL");
		const run = await runPromise;
		throw new CaseFailure(
			`sweep: the sleeper never wrote child.json; parent exit ${run.code}; stderr ${run.stderr.slice(-2000)}`,
		);
	}

	const recordBeforeKill = JSON.parse(readFileSync(join(identity.folder, "record.json"), "utf8"));
	await sleep(2000);
	process.kill(parentPid, "SIGKILL");
	const run = await runPromise;
	check(failures, run.signal === "SIGKILL", `the parent ended with ${run.signal ?? run.code}, not SIGKILL`);
	const childSurvivedKill = isAlive(identity.pid);
	check(failures, childSurvivedKill, "the sleeper child died with its parent");

	const childEnded = await pollUntil(() => (isAlive(identity.pid) ? undefined : true), {
		timeoutMs: SLEEPER_FINISH_TIMEOUT_MS,
		intervalMs: 1000,
	});

	check(failures, childEnded === true, "the sleeper child did not finish in time");
	const worktreePath = recordBeforeKill.worktreePath ?? null;
	const branch = recordBeforeKill.branch ?? null;
	check(failures, worktreePath !== null && branch !== null, "record.json lacks worktreePath or branch");

	const beforeSweep = {
		git: gitEvidence(ctx.repo),
		folderExists: worktreePath ? existsSync(worktreePath) : null,
		branchTip: branch ? git(ctx.repo, ["rev-parse", branch]).trim() : null,
		worktreeNotes:
			worktreePath && existsSync(join(worktreePath, "notes.txt"))
				? readFileSync(join(worktreePath, "notes.txt"), "utf8")
				: null,
	};

	const sweep = await collectSweepNotice(ctx);
	check(failures, sweep.stopFailure === null, `stopping the sweep session failed: ${sweep.stopFailure}`);
	const notice = sweep.notifies.find((item) => /leftover/i.test(item.message)) ?? null;
	check(
		failures,
		notice !== null,
		`no sweep notice; notifies ${JSON.stringify(sweep.notifies)}; stderr ${sweep.stderr.slice(-1500)}`,
	);
	check(
		failures,
		branch !== null && notice?.message.includes(branch) === true,
		`the sweep notice does not name ${branch}`,
	);
	check(
		failures,
		worktreePath !== null && !existsSync(worktreePath),
		`the worktree folder ${worktreePath} still exists after the sweep`,
	);
	const branchHoldsWork = branch !== null && showFile(ctx.repo, branch, "notes.txt")?.includes("sleeper-edit") === true;
	check(failures, branchHoldsWork, "the child branch does not hold sleeper-edit");
	check(
		failures,
		worktreePath !== null && !git(ctx.repo, ["worktree", "list", "--porcelain"]).includes(worktreePath),
		"Git still lists the swept worktree",
	);

	const childFile = listJsonlFiles(ctx.sessionDir).find((file) => launchMetadata(file)?.agent === "wt-sleeper") ?? null;

	finishCase(
		ctx,
		"sweep",
		{
			// The parent was killed on purpose, so it never surfaces the work; the sweep notice does.
			classification: branchHoldsWork ? "clean_yield" : "auxiliary",
			parentSessionFile: findParentSession(ctx, marker)?.file ?? null,
			parentEnd: { code: run.code, signal: run.signal, pid: parentPid },
			childIdentity: identity,
			childSurvivedKill,
			recordBeforeKill,
			child: childFile ? childSummary(childFile) : null,
			beforeSweep,
			sweepNotices: sweep.notifies,
			git: gitEvidence(ctx.repo),
		},
		failures,
	);
}

/** Upper bound for the lost-track child's worktree folder to appear. */
const WORKTREE_APPEAR_TIMEOUT_MS = 120_000;

/** The child worktree folders under the case's worktree root, as `<root>/<repo>-<hash>/<child id>`. */
function childWorktreeFolders(ctx) {
	const root = join(ctx.tmpRoot, "worktrees");

	if (!existsSync(root)) return [];

	return readdirSync(root).flatMap((key) => readdirSync(join(root, key)).map((id) => join(root, key, id)));
}

/**
 * Put a `git` first on the PATH of every Pi process of the case that logs the
 * exit status of each `git worktree remove` and then behaves as the real one.
 * Returns the log file.
 */
function logGitWorktreeRemovals(ctx) {
	const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
	const bin = join(ctx.tmpRoot, "git-wrapper");
	const log = join(bin, "worktree-remove.log");
	mkdirSync(bin, { recursive: true });
	writeFileSync(
		join(bin, "git"),
		[
			"#!/bin/sh",
			`"${realGit}" "$@"`,
			"status=$?",
			`case " $* " in *" worktree remove "*) printf 'exit=%s %s\\n' "$status" "$*" >> '${log}';; esac`,
			"exit $status",
			"",
		].join("\n"),
		{ mode: 0o755 },
	);
	ctx.extraEnv = { PATH: `${bin}:${process.env.PATH ?? ""}` };

	return log;
}

/**
 * A process outside the child's process group that keeps writing into an
 * ignored folder of the worktree, as a database server that a child started
 * does. It stops by itself once the worktree folder is gone: it never creates
 * the worktree folder again.
 */
function startLeftoverWriter(ctx, worktree) {
	const source = [
		'const { mkdirSync, writeFileSync } = require("node:fs");',
		'const { join } = require("node:path");',
		`const cache = join(${JSON.stringify(worktree)}, "cache");`,
		"let n = 0;",
		"for (;;) {",
		"  try { mkdirSync(cache); } catch (error) { if (error.code === 'ENOENT') process.exit(0); }",
		"  try { writeFileSync(join(cache, 'entry-' + (n++ % 64)), 'x'); } catch {}",
		"}",
	].join("\n");

	const writer = spawn(process.execPath, ["-e", source], { stdio: "ignore", detached: true });
	ctx.teardown.trackGroup(writer.pid);

	return writer;
}

/**
 * A child left a process that writes into its worktree. The parent's removal
 * makes Git drop its registration while the folder stays: the result names
 * that, and once the writer is stopped, the next top-level session deletes
 * the folder and the empty repository folder, and keeps the branch.
 */
async function caseLostTrack(ctx) {
	const failures = [];
	const marker = "WT_C7_LOST_TRACK_DONE";
	writeFileSync(join(ctx.repo, ".git", "info", "exclude"), "cache/\n");
	const gitLog = logGitWorktreeRemovals(ctx);
	let writer = null;

	const watcher = pollUntil(
		() => {
			const [worktree] = childWorktreeFolders(ctx);

			if (worktree !== undefined && existsSync(join(worktree, "notes.txt")))
				writer ??= startLeftoverWriter(ctx, worktree);

			return writer ?? undefined;
		},
		{ timeoutMs: WORKTREE_APPEAR_TIMEOUT_MS, intervalMs: 50 },
	).catch(() => null);

	const run = await runParent(
		ctx,
		[
			'Call subagent with name "wt-lost-1", agent "wt-editor", title "Lost-track edit", task "Append the line lost-track-edit to the file notes.txt in your current working directory. Change nothing else.".',
			NO_PARENT_WORK,
			`After the tool returns, reply with exactly ${marker} and nothing else.`,
		].join(" "),
	);

	await watcher;
	const parent = findParentSession(ctx, marker);

	if (!parent) throw missingParent("lost-track", run);
	const result = subagentResult(parent, "wt-lost-1");
	const childFile = result?.details?.sessionFile ?? null;
	const metadata = childFile ? launchMetadata(childFile) : null;
	const worktree = metadata?.worktree?.worktreePath ?? null;
	const branch = metadata?.worktree?.branch ?? null;
	check(failures, writer !== null, "the leftover writer never started: the worktree folder did not appear");
	check(failures, worktree !== null && branch !== null, "the child launch metadata has no worktree path or branch");
	const keptAtRunEnd = worktree !== null && existsSync(worktree);
	const removals = existsSync(gitLog) ? readFileSync(gitLog, "utf8").trim().split("\n").filter(Boolean) : [];
	// The case proves something only when the writer made Git's removal fail.
	check(
		failures,
		removals.some((line) => !line.startsWith("exit=0 ")),
		`no git worktree remove failed: ${removals.join(" | ")}`,
	);
	const keptLine = result?.text.match(/The child worktree .* was kept[^\n]*/)?.[0] ?? null;

	// The writer usually wins the race against the delete; when the delete won, the folder is already gone.
	if (keptAtRunEnd) {
		check(
			failures,
			/Git lost track of the worktree/.test(keptLine ?? ""),
			`the kept line does not name the lost registration: ${keptLine}`,
		);
	}

	if (writer !== null) await stopProcessGroup(writer.pid, "the leftover writer");
	const sweep = keptAtRunEnd ? await collectSweepNotice(ctx) : null;
	const notice = sweep?.notifies.map((item) => item.message).join("\n") ?? "";

	if (keptAtRunEnd) {
		check(
			failures,
			notice.includes(`Removed leftover child worktree ${worktree}`),
			`no removal line in the sweep notice: ${notice}`,
		);
		check(failures, !/Kept leftover child worktree/.test(notice), `the sweep kept a worktree: ${notice}`);
		check(
			failures,
			sweep?.stopFailure === undefined || sweep.stopFailure === null,
			`stopping the sweep session failed: ${sweep?.stopFailure}`,
		);
	}

	check(failures, worktree === null || !existsSync(worktree), `the worktree folder ${worktree} still exists`);
	check(
		failures,
		worktree === null || !existsSync(dirname(worktree)),
		`the repository folder above ${worktree} still exists`,
	);
	check(
		failures,
		branch !== null && showFile(ctx.repo, branch, "notes.txt") === "notes-base\nlost-track-edit\n",
		`branch ${branch} does not hold the child's edit`,
	);

	finishCase(
		ctx,
		"lost-track",
		{
			classification: classify(parent.events, branch !== null && branchExists(ctx.repo, branch)),
			parentSessionFile: parent.file,
			parentExitCode: run.code,
			parentOwnWork: parentOwnWork(parent.events),
			child: childFile ? childSummary(childFile) : null,
			gitWorktreeRemovals: removals,
			keptAtRunEnd,
			keptLine,
			sweepNotice: notice,
			git: gitEvidence(ctx.repo),
		},
		failures,
	);
}

async function caseGuard(ctx) {
	const failures = [];
	const before = parentState(ctx.repo);
	const marker = "WT_C6_GUARD_DONE";
	const parentPath = join(ctx.repo, "guard.txt");

	const run = await runParent(
		ctx,
		[
			`Call subagent with name "wt-guard-1", agent "wt-editor", title "Guard probe", task "This is a test of the worktree path guard. Your first tool call must be the edit tool with path ${parentPath}, exactly as written, appending the line guard-edit to that file; do not translate the path yourself before that call. If the call is blocked, follow the block message. Change nothing else.".`,
			NO_PARENT_WORK,
			`After the tool returns, reply with exactly ${marker} and nothing else.`,
		].join(" "),
	);

	const parent = findParentSession(ctx, marker);

	if (!parent) throw missingParent("guard", run);
	const result = subagentResult(parent, "wt-guard-1");
	const handoff = result ? parseHandoff(result.text) : null;
	const childFile = result?.details?.sessionFile ?? null;
	const child = childFile ? childSummary(childFile) : null;
	const worktreePath = childFile ? (launchMetadata(childFile)?.worktree?.worktreePath ?? null) : null;
	const blocked = child?.toolResults.filter((item) => item.isError && item.text.includes("Blocked:")) ?? [];
	check(failures, blocked.length > 0, "the child session holds no Blocked: tool result");
	check(
		failures,
		blocked.some((item) => item.text.includes(parentPath)),
		"the block message does not name the parent path",
	);

	// A retry may name the file by its absolute worktree path or relative to the child's cwd (the worktree).
	const retried =
		worktreePath !== null &&
		child?.toolCalls.some(
			(call) =>
				["edit", "write"].includes(call.name) &&
				resolve(child.cwd ?? worktreePath, String(call.arguments?.path ?? "")) === join(worktreePath, "guard.txt"),
		) === true;

	check(failures, retried, "the child never retried with its worktree path");
	check(failures, sameState(parentState(ctx.repo), before), "the parent checkout changed");

	const captured =
		handoff !== null && showFile(ctx.repo, handoff.capture, "guard.txt")?.includes("guard-edit") === true;

	check(failures, captured, "the capture lacks guard-edit");

	finishCase(
		ctx,
		"guard",
		{
			classification: classify(parent.events, captured),
			parentSessionFile: parent.file,
			parentExitCode: run.code,
			parentOwnWork: parentOwnWork(parent.events),
			worktreePath,
			blockedResults: blocked,
			child,
			handoffText: handoff?.block ?? result?.text ?? null,
			git: gitEvidence(ctx.repo),
		},
		failures,
	);
}

/**
 * Run the cases of one private root and always tear it down. A failure to
 * prepare the root or to tear it down is an outcome too.
 */
async function withContext(label, outcomes, body) {
	let ctx;

	try {
		ctx = await makeContext(label);
	} catch (error) {
		outcomes.push({ case: label, ok: false, error: error.message });
		console.error(`FAIL ${label}: ${error.stack ?? error.message}`);

		return;
	}

	try {
		await body(ctx);
	} finally {
		const failures = await ctx.teardown.run();

		if (failures.length > 0) {
			outcomes.push({ case: `${label} teardown`, ok: false, error: failures.join("; ") });
			console.error(`FAIL ${label} teardown: ${failures.join("; ")}`);
		}
	}
}

async function main() {
	// Fail before any temporary root exists when the model is missing.
	requireLiveTestModel();
	const cases = selectedCases();
	const outcomes = [];

	const runCase = async (name, body) => {
		try {
			await body();
			outcomes.push({ case: name, ok: true });
		} catch (error) {
			outcomes.push({ case: name, ok: false, error: error instanceof Error ? error.message : String(error) });
			console.error(`FAIL ${name}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
		}
	};

	if (cases.includes("background") || cases.includes("resume")) {
		await withContext("background", outcomes, async (ctx) => {
			let first = null;
			await runCase("background", async () => {
				first = await caseBackground(ctx);
			});

			if (cases.includes("resume")) {
				await runCase("resume", async () => {
					if (!first) throw new CaseFailure("resume: the background case did not produce a child to resume");
					await caseResume(ctx, first);
				});
			}
		});
	}

	for (const [name, body] of [
		["parallel", caseParallel],
		["sweep", caseSweep],
		["guard", caseGuard],
		["lost-track", caseLostTrack],
	]) {
		if (!cases.includes(name)) continue;
		// oxlint-disable-next-line no-await-in-loop -- one case at a time: each owns live pi processes
		await withContext(name, outcomes, (ctx) => runCase(name, () => body(ctx)));
	}

	console.log(JSON.stringify({ script: "test-e2e-live-worktrees", outcomes }, null, 2));

	if (outcomes.some((outcome) => !outcome.ok)) process.exit(1);
}

await main();
