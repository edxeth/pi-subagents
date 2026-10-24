#!/usr/bin/env node
/**
 * Offline regression checks for scripts/live-test-teardown.mjs. No model and
 * no Pi process: fixture processes only.
 *
 *   orphaned-descendant  A tracked owner exits on SIGTERM; its detached
 *                        descendant (own process group, no temp-root string in
 *                        its arguments) ignores SIGTERM. The teardown must
 *                        escalate it and remove the root only after it is gone.
 *   reused-pid           Simulated process table: an owned process exited and
 *                        its pid now belongs to an unrelated process (other
 *                        start time) with a child. Neither may become owned
 *                        or be selected for a signal. No process is signalled.
 *   no-process-table     Process inspection fails (PATH without ps). The
 *                        teardown must remove the credential copies, keep and
 *                        report the root, and the runner must exit non-zero.
 *
 * Usage: npm run test:live-test-teardown
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { pollUntil } from "./live-test-poll.mjs";
import { CREDENTIAL_FILES, createRootTeardown, discoverOwned, stillRunning } from "./live-test-teardown.mjs";

const CHILD_MODE = "--no-process-table-child";

/** Upper bound for the fixture owner to report its descendant's pid. */
const FIXTURE_START_TIMEOUT_MS = 10_000;

function makeRoot() {
	const root = mkdtempSync(join(tmpdir(), "pi-teardown-check-"));
	const configDir = join(root, "agent");
	mkdirSync(configDir);

	for (const name of CREDENTIAL_FILES) writeFileSync(join(configDir, name), "{}\n");

	return { root, configDir };
}

function isAlive(pid) {
	try {
		process.kill(pid, 0);

		return true;
	} catch (error) {
		return error.code !== "ESRCH";
	}
}

/** A process that is still in the process table but not a zombie. */
function isRunning(pid) {
	const result = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });

	return result.status === 0 && !result.stdout.trim().startsWith("Z");
}

async function checkOrphanedDescendant() {
	const { root, configDir } = makeRoot();
	let descendantRunningAtRemoval = null;
	let descendantPid = null;

	const teardown = createRootTeardown({
		tmpRoot: root,
		configDir,
		removeRoot: () => {
			descendantRunningAtRemoval = descendantPid === null ? null : isRunning(descendantPid);
			rmSync(root, { recursive: true, force: true });
		},
	});

	// The owner starts a descendant in its own process group that ignores SIGTERM, prints its pid,
	// and exits on SIGTERM itself. Neither command line names the root.
	const descendantScript = 'trap "" TERM; while :; do sleep 1; done';

	const ownerScript = [
		'const { spawn } = require("node:child_process");',
		`const child = spawn("sh", ["-c", ${JSON.stringify(descendantScript)}], { detached: true, stdio: "ignore" });`,
		"child.unref();",
		"process.stdout.write(String(child.pid) + '\\n');",
		"setInterval(() => {}, 1000);",
	].join("\n");

	const owner = spawn(process.execPath, ["-e", ownerScript], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
	teardown.trackGroup(owner.pid);
	let output = "";
	owner.stdout.on("data", (chunk) => (output += chunk));

	descendantPid =
		(await pollUntil(() => (/^\d+\n/.test(output) ? Number(output.trim()) : undefined), {
			timeoutMs: FIXTURE_START_TIMEOUT_MS,
			intervalMs: 50,
		})) ?? null;

	const failures = await teardown.run();
	const problems = [];

	if (descendantPid === null) problems.push("the fixture owner never reported its descendant");

	if (failures.length > 0) problems.push(`teardown failures: ${JSON.stringify(failures)}`);

	if (descendantRunningAtRemoval !== false)
		problems.push(`the descendant was running when the root was removed: ${descendantRunningAtRemoval}`);

	if (descendantPid !== null && isAlive(descendantPid)) problems.push(`the descendant ${descendantPid} is still alive`);

	if (existsSync(root)) problems.push(`the root ${root} still exists`);

	if (descendantPid !== null && isAlive(descendantPid)) process.kill(descendantPid, "SIGKILL");
	rmSync(root, { recursive: true, force: true });

	return problems;
}

/** One simulated process-table row, in the shape the teardown's ps reader produces. */
function row(pid, ppid, pgid, start, args) {
	return { pid, ppid, pgid, zombie: false, start, args };
}

/** Simulated PID reuse: discovery and signal selection on a fake table, so nothing is signalled. */
function checkReusedPid() {
	const root = "/tmp/pi-teardown-check-simulated-root";
	const ownedStart = "Sat Oct 24 10:00:00 2026";
	const reusedStart = "Sat Oct 24 11:00:00 2026";
	const retained = new Map();

	// First table: the owned process 4242 names the root.
	discoverOwned(root, new Set(), retained, [row(4242, 1, 4242, ownedStart, `pi --session-dir ${root}/sessions`)]);

	// Later table: 4242 belongs to an unrelated process with another start time and a child 4243.
	const reusedTable = [
		row(4242, 1, 4242, reusedStart, "unrelated-daemon"),
		row(4243, 4242, 4242, reusedStart, "unrelated-worker"),
	];

	discoverOwned(root, new Set(), retained, reusedTable);
	const problems = [];
	const retainedPids = [...retained.values()].map((identity) => `${identity.pid}@${identity.start}`);

	if (retained.size !== 1) problems.push(`retained grew past the dead owned identity: ${JSON.stringify(retainedPids)}`);

	const targets = stillRunning(retained, reusedTable).map((identity) => identity.pid);

	if (targets.length > 0) problems.push(`signal targets on the reused table: ${JSON.stringify(targets)}`);

	return problems;
}

/** Child side of no-process-table: PATH has no ps, so every process inspection fails. */
async function noProcessTableChild() {
	const { root, configDir } = makeRoot();

	const teardown = createRootTeardown({
		tmpRoot: root,
		configDir,
		removeRoot: () => rmSync(root, { recursive: true, force: true }),
	});

	const failures = await teardown.run();
	process.stdout.write(`${JSON.stringify({ root, failures })}\n`);
	process.exit(failures.length > 0 ? 1 : 0);
}

function checkNoProcessTable() {
	const result = spawnSync(process.execPath, [import.meta.filename, CHILD_MODE], {
		encoding: "utf8",
		env: { ...process.env, PATH: "/nonexistent-path-for-teardown-check" },
	});

	const problems = [];
	let report = null;

	try {
		report = JSON.parse(result.stdout.trim().split("\n").at(-1));
	} catch {
		problems.push(
			`the child printed no report; status ${result.status}; stdout ${result.stdout}; stderr ${result.stderr}`,
		);

		return problems;
	}

	const configDir = join(report.root, "agent");

	if (result.status === 0) problems.push("the runner exited 0 although the teardown could not prove a stop");

	if (!existsSync(report.root)) problems.push("the root was removed without proof that no owned process runs");

	for (const name of CREDENTIAL_FILES) {
		if (existsSync(join(configDir, name))) problems.push(`the credential copy ${name} was not removed`);
	}

	if (!report.failures.some((failure) => failure.includes(report.root)))
		problems.push("no failure names the kept root");

	if (!report.failures.some((failure) => failure.includes("ps")))
		problems.push("no failure reports the process-table error");
	rmSync(report.root, { recursive: true, force: true });

	return problems;
}

async function main() {
	if (process.argv[2] === CHILD_MODE) {
		await noProcessTableChild();

		return;
	}

	const results = {
		"orphaned-descendant": await checkOrphanedDescendant(),
		"reused-pid": checkReusedPid(),
		"no-process-table": checkNoProcessTable(),
	};

	console.log(JSON.stringify(results, null, 2));

	if (Object.values(results).some((problems) => problems.length > 0)) process.exit(1);
}

await main();
