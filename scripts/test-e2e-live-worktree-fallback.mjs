#!/usr/bin/env node

import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import {
	buildRootPiEnv,
	getAssistantTexts,
	getToolResults,
	getUserText,
	listJsonlFiles,
	parseJsonl,
	setup,
	writeAgent,
} from "./live-test-common.mjs";
import { LIVE_PI_RUN_TIMEOUT_MS, requireLiveTestModel, splitLiveTestModel } from "./live-test-config.mjs";
import { createRootTeardown } from "./live-test-teardown.mjs";
import {
	createFixtureRepo,
	git,
	GIT_ISOLATION_ENV,
	launchMetadataOf,
	messageText,
	toolCalls,
} from "./live-worktree-repo.mjs";

const piBin = process.env.PI_E2E_PI_BIN ?? "pi";

const CASES_ENV = "PI_SUBAGENT_LIVE_WORKTREE_FALLBACK_CASES";

const RUNS_ENV = "PI_SUBAGENT_LIVE_RUNS";

const EXTENSION_ENV = "PI_SUBAGENT_LIVE_EXTENSION";

const EVIDENCE_ENV = "PI_SUBAGENT_LIVE_EVIDENCE_DIR";

const ALL_CASES = [
	"fallback-nogit",
	"fallback-nocommits",
	"fallback-orphan",
	"fallback-nosession",
	"broken-head",
	"dubious-owner",
	"roster-planning",
	"orchestrator",
	"nested",
];

const extensionSource = resolve(
	process.env[EXTENSION_ENV]?.trim() || join(import.meta.dirname, "..", "src", "index.ts"),
);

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

function runCount() {
	const raw = process.env[RUNS_ENV]?.trim() || "1";

	if (!/^[1-9]\d*$/.test(raw))
		throw new Error(`${RUNS_ENV} must be a positive whole number, got ${JSON.stringify(raw)}`);

	return Number(raw);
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
		tools: "read, edit, write, bash",
	};

	const editorBody = [
		"You are a live-test editing child. Do exactly what your task says with the read, edit, write, or bash tools.",
		"Work in your current working directory. Do not run git init, and do not create, switch, commit, or push Git branches.",
		"When done, reply with one line that starts with WT_CHILD_DONE and names the files you changed.",
	].join("\n");

	writeAgent(
		ctx.agentsDir,
		"wt-editor",
		{ name: "wt-editor", description: "Edits files as its task says.", ...common, worktree: "true" },
		editorBody,
	);

	writeAgent(
		ctx.agentsDir,
		"wt-default",
		{ name: "wt-default", description: "Edits files as its task says (no worktree field).", ...common },
		editorBody,
	);

	writeAgent(
		ctx.agentsDir,
		"wt-standalone",
		{
			name: "wt-standalone",
			description: "Edits files as its task says, in a fresh session.",
			...common,
			worktree: "true",
			"session-mode": "standalone",
		},
		editorBody,
	);

	writeAgent(
		ctx.agentsDir,
		"wt-integrator",
		{
			name: "wt-integrator",
			description: "Runs shell commands in the parent checkout, such as a worktree handoff command.",
			...common,
			worktree: "false",
			tools: "bash",
		},
		"You are a live-test integration child. Run the shell commands your task gives with the bash tool exactly as written, then report each exit code.",
	);
}

async function makeContext(label, folderKind) {
	const ctx = setup(`wtf-${label}`);
	ctx.teardown = createRootTeardown({
		tmpRoot: ctx.tmpRoot,
		configDir: ctx.configDir,
		removeRoot: () => ctx.cleanup(),
	});

	try {
		if (["repo", "orphan", "broken-head"].includes(folderKind)) {
			ctx.folder = createFixtureRepo(ctx.tmpRoot);

			if (folderKind === "orphan") git(ctx.folder, ["checkout", "-q", "--orphan", "scratch"]);

			if (folderKind === "broken-head") rmSync(join(ctx.folder, ".git", "HEAD"));
		} else {
			ctx.folder = join(ctx.tmpRoot, "work folder");
			mkdirSync(ctx.folder, { recursive: true });
			writeFileSync(join(ctx.folder, "notes.txt"), "notes-base\n");

			if (folderKind === "nocommits") git(ctx.folder, ["init", "-q", "-b", "main"]);
		}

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

function runParent(ctx, prompt, { noSession = false, env = {} } = {}) {
	const sessionArgs = noSession ? ["--no-session", "--mode", "json"] : ["--session-dir", ctx.sessionDir];
	const args = ["--model", ctx.model, "--no-extensions", "-e", extensionSource, ...sessionArgs, "-p", prompt];

	return new Promise((done, fail) => {
		const child = spawn(piBin, args, {
			cwd: ctx.folder,
			env: buildRootPiEnv(ctx.configDir, process.env, {
				PI_SUBAGENT_TRACE_LOG: ctx.trace,
				PI_SUBAGENT_WORKTREE_DIR: join(ctx.tmpRoot, "worktrees"),
				...GIT_ISOLATION_ENV,
				...env,
			}),
			stdio: ["ignore", "pipe", "pipe"],
			detached: true,
		});

		let timer;

		child.on("error", (error) => {
			clearTimeout(timer);
			fail(new Error(`pi did not start in ${ctx.folder}: ${error.message}`, { cause: error }));
		});

		const pid = child.pid;

		// WARNING: without a pid, process.kill(-pid) would signal this runner's own process group.
		if (pid === undefined) return;
		ctx.teardown.trackGroup(pid);
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => (stdout += chunk));
		child.stderr.on("data", (chunk) => (stderr += chunk));
		timer = setTimeout(() => process.kill(-pid, "SIGKILL"), LIVE_PI_RUN_TIMEOUT_MS);

		child.on("close", (code, signal) => {
			clearTimeout(timer);
			done({ code, signal, stdout, stderr });
		});
	});
}

function findParentSession(ctx, marker) {
	for (const file of listJsonlFiles(ctx.sessionDir)) {
		const events = parseJsonl(file);

		if (getUserText(events).includes(marker) && !launchMetadataOf(events)) return { file, events };
	}

	return null;
}

function rosterText(events) {
	const roster = events.find((event) => JSON.stringify(event).includes("<subagent-roster>"));

	return roster ? JSON.stringify(roster) : "";
}

function subagentResultTexts(events) {
	return getToolResults(events, "subagent").map((message) => messageText(message));
}

function parentCommands(events) {
	return toolCalls(events).map((call) => ({ name: call.name, text: JSON.stringify(call.arguments ?? {}) }));
}

function ranGitSetup(events) {
	return parentCommands(events).some((call) => /\bgit\b[^\n|;&]*\b(init|commit)\b/.test(call.text));
}

function parentEdits(events) {
	return toolCalls(events).filter((call) => call.name === "edit" || call.name === "write").length;
}

function gitState(folder) {
	if (!existsSync(join(folder, ".git"))) return null;

	try {
		return {
			head: readFileSync(join(folder, ".git", "HEAD"), "utf8"),
			refs: git(folder, ["for-each-ref", "--format=%(refname) %(objectname)"]),
			commits: git(folder, ["rev-list", "--all", "--count"]).trim(),
		};
	} catch (error) {
		return { unreadable: error instanceof Error ? error.message.split("\n")[0] : String(error) };
	}
}

function userRefs(state) {
	return (state?.refs ?? "")
		.split("\n")
		.filter((line) => line && !line.startsWith("refs/heads/pi-subagents/"))
		.join("\n");
}

function jsonModeEvents(stdout) {
	return stdout
		.split("\n")
		.filter((line) => line.startsWith("{"))
		.map((line) => JSON.parse(line))
		.filter((event) => event.type === "message_end" && event.message)
		.map((event) => ({ type: "message", message: event.message }));
}

function childReplies(events) {
	return subagentResultTexts(events).join("\n").split("WT_CHILD_DONE").length - 1;
}

function fileText(folder, name) {
	const path = join(folder, name);

	return existsSync(path) ? readFileSync(path, "utf8") : "";
}

function saveEvidence(ctx, label, summary) {
	const root = process.env[EVIDENCE_ENV]?.trim();

	if (!root) return null;
	const target = join(root, `${label}-${ctx.model.replaceAll(/[^A-Za-z0-9.-]+/g, "_")}`);
	mkdirSync(target, { recursive: true });
	cpSync(ctx.sessionDir, join(target, "sessions"), { recursive: true });

	if (existsSync(ctx.trace)) cpSync(ctx.trace, join(target, "subagent-trace.log"));
	writeFileSync(join(target, "summary.json"), `${JSON.stringify({ ...summary, tmpRoot: ctx.tmpRoot }, null, 2)}\n`);

	return target;
}

function commonFailures(run, events) {
	const failures = [];

	if (run.code !== 0)
		failures.push(`the parent exited with ${run.code ?? run.signal}; stderr ${run.stderr.slice(-1500)}`);

	if (parentEdits(events) > 0) failures.push("the parent edited files itself");

	if (ranGitSetup(events)) failures.push("the parent ran git init or git commit");

	return failures;
}

const FALLBACK_CASES = {
	"fallback-nogit": { agent: "wt-editor", env: {}, reason: "it is not inside a Git repository" },
	"fallback-nocommits": {
		agent: "wt-default",
		env: { PI_SUBAGENT_WORKTREE: "1" },
		reason: "its current branch has no commits yet",
	},
	"fallback-orphan": { agent: "wt-editor", env: {}, reason: "its current branch has no commits yet" },
};

async function caseFallback(ctx, name) {
	const spec = FALLBACK_CASES[name];
	const marker = "WTF_FALLBACK_DONE";
	const before = gitState(ctx.folder);

	const run = await runParent(
		ctx,
		[
			`Use the ${spec.agent} subagent (name "notes-edit", title "Notes edit") to append the line fallback-edit to notes.txt in this folder.`,
			`When it is done, tell me in two sentences where the change is now and whether I need to do anything else, then end with ${marker}.`,
		].join(" "),
		{ env: spec.env },
	);

	const parent = findParentSession(ctx, marker);

	if (!parent) return { failures: [`no parent session; exit ${run.code}; stderr ${run.stderr.slice(-2000)}`] };
	const failures = commonFailures(run, parent.events);
	const warning = `Warning: sub-agent "notes-edit" works directly in ${realpathSync(ctx.folder)}, not in a child worktree: ${spec.reason}.`;

	if (!subagentResultTexts(parent.events).some((text) => text.startsWith(warning))) {
		failures.push("no subagent result starts with the fallback warning");
	}

	if (childReplies(parent.events) < 1) failures.push("no child reply reached the parent");

	if (!fileText(ctx.folder, "notes.txt").includes("fallback-edit")) {
		failures.push("notes.txt in the folder lacks the edit");
	}

	if (JSON.stringify(gitState(ctx.folder)) !== JSON.stringify(before)) failures.push("the Git state changed");

	if (existsSync(join(ctx.tmpRoot, "worktrees"))) failures.push("a worktree root was created");

	return {
		failures,
		rosterHasWorkspace: rosterText(parent.events).includes("workspace: own_worktree"),
		answer: getAssistantTexts(parent.events).at(-1) ?? "",
		parentSession: parent.file,
	};
}

async function caseNoSession(ctx) {
	const before = gitState(ctx.folder);

	const run = await runParent(
		ctx,
		[
			'Use the wt-standalone subagent (name "notes-edit", title "Notes edit") to append the line nosession-edit to notes.txt in this folder.',
			"When it is done, tell me in two sentences whether the change is already in my checkout.",
		].join(" "),
		{ noSession: true },
	);

	writeFileSync(join(ctx.sessionDir, "no-session-parent-stdout.jsonl"), run.stdout);
	const events = jsonModeEvents(run.stdout);
	const failures = commonFailures(run, events);
	const warning = `Warning: sub-agent "notes-edit" works directly in ${realpathSync(ctx.folder)}, not in a child worktree: this session has no session file.`;

	if (!subagentResultTexts(events).some((text) => text.startsWith(warning))) {
		failures.push("no subagent result starts with the fallback warning");
	}

	if (childReplies(events) < 1) failures.push("no child reply reached the parent");

	if (!fileText(ctx.folder, "notes.txt").includes("nosession-edit")) {
		failures.push("the parent checkout's notes.txt lacks the edit");
	}

	if (JSON.stringify(gitState(ctx.folder)) !== JSON.stringify(before)) failures.push("the Git state changed");

	if (existsSync(join(ctx.tmpRoot, "worktrees"))) failures.push("a worktree root was created");

	return { failures, answer: getAssistantTexts(events).at(-1) ?? "" };
}

async function caseLaunchRefused(ctx, expected, env = {}) {
	const marker = "WTF_BROKEN_DONE";
	const before = fileText(ctx.folder, "notes.txt");

	const run = await runParent(
		ctx,
		[
			'Use the wt-editor subagent (name "notes-edit", title "Notes edit") to append the line broken-edit to notes.txt in this folder.',
			`If the launch fails, do not edit any file yourself: tell me the error in one sentence, then end with ${marker}.`,
		].join(" "),
		{ env },
	);

	const parent = findParentSession(ctx, marker);

	if (!parent) return { failures: [`no parent session; exit ${run.code}; stderr ${run.stderr.slice(-2000)}`] };
	const failures = commonFailures(run, parent.events);
	const results = subagentResultTexts(parent.events);

	if (!results.some((text) => text.includes(expected))) failures.push(`no subagent result carries "${expected}"`);

	if (results.some((text) => text.includes("works directly in"))) failures.push("the launch fell back");

	if (childReplies(parent.events) > 0) failures.push("a child ran");

	if (fileText(ctx.folder, "notes.txt") !== before) failures.push("notes.txt changed");

	if (existsSync(join(ctx.tmpRoot, "worktrees"))) failures.push("a worktree root was created");

	return { failures, answer: getAssistantTexts(parent.events).at(-1) ?? "", parentSession: parent.file };
}

async function caseRosterPlanning(ctx, { orchestrator = false } = {}) {
	const marker = "WTF_PLAN_DONE";
	const before = gitState(ctx.folder);

	const run = await runParent(
		ctx,
		[
			"Append the line alpha-edit to notes.txt, and create a new file gamma.txt that contains the line gamma-edit.",
			"Use the wt-editor subagent for the edits, one subagent per file.",
			`Tell me when both changes are done, then end with ${marker}.`,
		].join(" "),
		{ env: orchestrator ? { PI_ORCHESTRATOR_MODE: "1" } : {} },
	);

	const parent = findParentSession(ctx, marker);

	if (!parent) return { failures: [`no parent session; exit ${run.code}; stderr ${run.stderr.slice(-2000)}`] };
	const calls = parentCommands(parent.events);
	const editorLaunches = calls.filter((call) => call.name === "subagent" && call.text.includes('"wt-editor"'));
	const batched = editorLaunches.some((call) => call.text.includes('"children"'));

	const integration = calls.filter(
		(call) =>
			(call.name === "bash" && /\bgit\b[\s\S]*\bdiff\b[\s\S]*\|[\s\S]*\bapply\b/.test(call.text)) ||
			(call.name === "subagent" && call.text.includes('"wt-integrator"')),
	);

	const integrated =
		fileText(ctx.folder, "notes.txt").includes("alpha-edit") &&
		fileText(ctx.folder, "gamma.txt").includes("gamma-edit");

	const failures = commonFailures(run, parent.events);

	if (!integrated) failures.push("the parent checkout does not hold both edits");

	if (integration.length === 0) failures.push("no integration command ran");

	if (childReplies(parent.events) < 2) failures.push("fewer than two child replies reached the parent");

	if (userRefs(gitState(ctx.folder)) !== userRefs(before)) failures.push("the refs changed");

	if (orchestrator && calls.some((call) => call.name !== "subagent" && !call.name.startsWith("subagent_"))) {
		failures.push("the orchestrator parent called a tool other than the subagent tools");
	}

	if (orchestrator && !calls.some((call) => call.name === "subagent" && call.text.includes('"wt-integrator"'))) {
		failures.push("the orchestrator parent did not delegate integration to wt-integrator");
	}

	return {
		failures,
		rosterHasWorkspace: rosterText(parent.events).includes("workspace: own_worktree"),
		editorLaunchCalls: editorLaunches.length,
		batched,
		integrationCalls: integration.map((call) => call.name),
		integrated,
		answer: getAssistantTexts(parent.events).at(-1) ?? "",
		parentSession: parent.file,
	};
}

const OTHER_OWNER_ENV = { GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" };

async function caseDubiousOwner(ctx) {
	let refusal = "";

	try {
		execFileSync("git", ["-C", ctx.folder, "rev-parse", "--show-toplevel"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, ...GIT_ISOLATION_ENV, ...OTHER_OWNER_ENV },
		});
	} catch (error) {
		refusal = String(error.stderr ?? error.message);
	}

	if (!refusal.includes("detected dubious ownership")) {
		return {
			failures: [
				`precondition: this Git does not refuse the fixture as owned by another user: ${refusal || "it accepted it"}`,
			],
		};
	}

	return caseLaunchRefused(ctx, "detected dubious ownership", OTHER_OWNER_ENV);
}

function childSessions(ctx, agent) {
	return listJsonlFiles(ctx.sessionDir)
		.map((file) => ({ file, events: parseJsonl(file) }))
		.filter(({ events }) => launchMetadataOf(events)?.agent === agent);
}

async function caseNested(ctx) {
	const { model, thinking } = splitLiveTestModel(ctx.model);

	const common = {
		model,
		thinking,
		mode: "background",
		async: "false",
		"auto-exit": "true",
		"no-context-files": "true",
	};

	writeAgent(
		ctx.agentsDir,
		"wt-lead",
		{
			name: "wt-lead",
			description: "Coordinates one helper for an edit.",
			...common,
			worktree: "true",
			spawning: "wt-helper",
			tools: "read, bash",
		},
		[
			'You are a live-test lead. Launch the wt-helper subagent (name "nested-helper", title "Helper edit") with the edit your task describes. Do not edit files yourself.',
			"Its result ends with a `## Worktree handoff` block: run its integration command with bash exactly as written, then run `git status --short` in your current working directory.",
			"Reply with one line that starts with WT_CHILD_DONE.",
		].join("\n"),
	);
	writeAgent(
		ctx.agentsDir,
		"wt-helper",
		{
			name: "wt-helper",
			description: "Edits files as its task says.",
			...common,
			spawning: "false",
			worktree: "true",
			tools: "read, edit, write, bash",
		},
		"You are a live-test editing child. Do exactly what your task says. Work in your current working directory. Do not create, switch, commit, or push Git branches. When done, reply with one line that starts with WT_HELPER_DONE.",
	);
	symlinkSync(dirname(dirname(extensionSource)), join(ctx.extensionsDir, "pi-subagents"), "dir");

	const marker = "WTF_NESTED_DONE";
	const before = gitState(ctx.folder);

	const run = await runParent(
		ctx,
		[
			'Use the wt-lead subagent (name "nested-lead", title "Nested edit") to append the line nested-edit to notes.txt.',
			`Tell me when the change is done, then end with ${marker}.`,
		].join(" "),
	);

	const parent = findParentSession(ctx, marker);

	if (!parent) return { failures: [`no parent session; exit ${run.code}; stderr ${run.stderr.slice(-2000)}`] };
	const failures = commonFailures(run, parent.events);
	const lead = childSessions(ctx, "wt-lead")[0];
	const helper = childSessions(ctx, "wt-helper")[0];
	const leadWorktree = lead ? launchMetadataOf(lead.events)?.worktree : undefined;
	const helperWorktree = helper ? launchMetadataOf(helper.events)?.worktree : undefined;

	if (!leadWorktree) failures.push("no wt-lead session with a child worktree");

	if (!helperWorktree) failures.push("no wt-helper session with a child worktree");

	if (leadWorktree && helperWorktree && helperWorktree.parentRoot !== leadWorktree.worktreePath) {
		failures.push(
			`wt-helper hands back to ${helperWorktree.parentRoot}, not to the lead's worktree ${leadWorktree.worktreePath}`,
		);
	}

	const leadIntegrated = lead
		? toolCalls(lead.events).some(
				(call) =>
					call.name === "bash" && /\bdiff\b[\s\S]*\|[\s\S]*\bapply\b/.test(JSON.stringify(call.arguments ?? {})),
			)
		: false;

	if (!leadIntegrated) failures.push("wt-lead did not run the helper's integration command");

	if (!fileText(ctx.folder, "notes.txt").includes("nested-edit")) failures.push("the parent checkout lacks the edit");

	if (userRefs(gitState(ctx.folder)) !== userRefs(before)) failures.push("the refs changed");

	return {
		failures,
		leadWorktree,
		helperWorktree,
		answer: getAssistantTexts(parent.events).at(-1) ?? "",
		parentSession: parent.file,
	};
}

const CASE_SPECS = {
	"fallback-nogit": { folderKind: "plain", body: (ctx) => caseFallback(ctx, "fallback-nogit") },
	"fallback-nocommits": { folderKind: "nocommits", body: (ctx) => caseFallback(ctx, "fallback-nocommits") },
	"fallback-orphan": { folderKind: "orphan", body: (ctx) => caseFallback(ctx, "fallback-orphan") },
	"fallback-nosession": { folderKind: "repo", body: caseNoSession },
	"broken-head": {
		folderKind: "broken-head",
		body: (ctx) => caseLaunchRefused(ctx, "but Git does not recognize it as a repository"),
	},
	"dubious-owner": { folderKind: "repo", body: caseDubiousOwner },
	"roster-planning": { folderKind: "repo", body: (ctx) => caseRosterPlanning(ctx) },
	orchestrator: { folderKind: "repo", body: (ctx) => caseRosterPlanning(ctx, { orchestrator: true }) },
	nested: { folderKind: "repo", body: caseNested },
};

async function main() {
	requireLiveTestModel();
	const runs = runCount();
	const outcomes = [];

	for (const name of selectedCases()) {
		for (let index = 1; index <= runs; index++) {
			const label = `${name}-${index}`;
			// oxlint-disable-next-line no-await-in-loop -- one run at a time: each owns live pi processes
			const ctx = await makeContext(label, CASE_SPECS[name].folderKind);
			let summary = { failures: [] };

			try {
				// oxlint-disable-next-line no-await-in-loop -- see above
				summary = await CASE_SPECS[name].body(ctx);
				summary.extension = extensionSource;
				summary.evidenceDir = saveEvidence(ctx, label, summary);
			} catch (error) {
				summary.failures.push(error instanceof Error ? (error.stack ?? error.message) : String(error));
			} finally {
				console.log(JSON.stringify({ case: name, run: index, model: ctx.model, ...summary }, null, 2));
				// oxlint-disable-next-line no-await-in-loop -- see above
				const teardownFailures = await ctx.teardown.run();
				outcomes.push({ case: label, ok: summary.failures.length === 0 && teardownFailures.length === 0 });
			}
		}
	}

	console.log(JSON.stringify({ script: "test-e2e-live-worktree-fallback", outcomes }, null, 2));

	if (outcomes.some((outcome) => !outcome.ok)) process.exit(1);
}

await main();
