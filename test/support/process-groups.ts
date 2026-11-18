import { spawn } from "node:child_process";

/**
 * Fixture processes for proof-of-stop tests. Each one leads its own process
 * group (`detached: true` makes its PID the group id), so a test can tell its
 * group apart from the test runner's and kill all of it in teardown.
 */

export interface FixtureIdentity {
	pid: number;
	pgid: number;
}

/** Keeps a Node fixture alive without busy work until a signal ends it. */
const SLEEPER_SOURCE = "setInterval(() => {}, 1000);";

/**
 * A group leader that starts a sleeper in its own group, prints the sleeper's
 * PID, and exits: the sleeper outlives its group leader.
 */
const ORPHANING_LEADER_SOURCE = `
const { spawn } = require("node:child_process");
const { writeSync } = require("node:fs");
const member = spawn(process.execPath, ["-e", ${JSON.stringify(SLEEPER_SOURCE)}], { stdio: "ignore" });
member.unref();
writeSync(1, member.pid + "\\n");
process.exit(0);
`;

const fixtureGroups = new Set<number>();

function startedPid(pid: number | undefined, label: string): number {
	if (pid === undefined) throw new Error(`the ${label} fixture process did not start`);

	return pid;
}

/** Register a group that a test started itself, so `killFixtureGroups` kills it too. */
export function adoptFixtureGroup(pgid: number): void {
	fixtureGroups.add(pgid);
}

/** A live process that leads its own group. Killed by `killFixtureGroups`. */
export function startSleeperGroup(): FixtureIdentity {
	const child = spawn(process.execPath, ["-e", SLEEPER_SOURCE], { detached: true, stdio: "ignore" });
	const pid = startedPid(child.pid, "sleeper");

	child.unref();
	fixtureGroups.add(pid);

	return { pid, pgid: pid };
}

/** The identity of a group leader that exited alone and was reaped: no process and no group member remain. */
export async function reapedIdentity(): Promise<FixtureIdentity> {
	const child = spawn(process.execPath, ["-e", ""], { detached: true, stdio: "ignore" });
	const pid = startedPid(child.pid, "short-lived");

	await new Promise<void>((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", () => resolve());
	});

	return { pid, pgid: pid };
}

export interface OrphanedGroup extends FixtureIdentity {
	/** The PID of the sleeper that still runs in the group after its leader exited. */
	memberPid: number;
}

/** A group whose leader exited and was reaped while one member keeps running. Killed by `killFixtureGroups`. */
export async function startOrphanedGroup(): Promise<OrphanedGroup> {
	const leader = spawn(process.execPath, ["-e", ORPHANING_LEADER_SOURCE], {
		detached: true,
		stdio: ["ignore", "pipe", "ignore"],
	});

	const pid = startedPid(leader.pid, "group leader");

	fixtureGroups.add(pid);
	let output = "";

	leader.stdout.on("data", (chunk: Buffer) => {
		output += chunk.toString("utf8");
	});

	await new Promise<void>((resolve, reject) => {
		leader.once("error", reject);
		leader.once("close", () => resolve());
	});

	const memberPid = Number(output.trim());

	if (!Number.isInteger(memberPid) || memberPid <= 0) {
		throw new Error(`the group leader did not report its member's PID, it printed "${output}"`);
	}

	return { pid, pgid: pid, memberPid };
}

function isMissingProcess(error: Error): boolean {
	return "code" in error && error.code === "ESRCH";
}

/** SIGKILL every group a fixture above started. A group that is already gone is fine. */
export function killFixtureGroups(): void {
	for (const pgid of fixtureGroups) {
		try {
			process.kill(-pgid, "SIGKILL");
		} catch (error) {
			if (!(error instanceof Error && isMissingProcess(error))) throw error;
		}
	}

	fixtureGroups.clear();
}
