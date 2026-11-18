import { spawn } from "node:child_process";

export interface FixtureIdentity {
	pid: number;
	pgid: number;
}

const SLEEPER_SOURCE = "setInterval(() => {}, 1000);";

const ORPHANING_LEADER_SOURCE = `
const { spawn } = require("node:child_process");
const { writeSync } = require("node:fs");
const member = spawn(process.execPath, ["-e", ${JSON.stringify(SLEEPER_SOURCE)}], { stdio: "ignore" });
member.unref();
writeSync(1, member.pid + "\\n");
process.exit(0);
`;

const fixtureGroups = new Set<number>();

function startedPid(pid: number | undefined, label: string) {
	if (pid === undefined) throw new Error(`the ${label} fixture process did not start`);

	return pid;
}

export function adoptFixtureGroup(pgid: number) {
	fixtureGroups.add(pgid);
}

export function startSleeperGroup() {
	const child = spawn(process.execPath, ["-e", SLEEPER_SOURCE], { detached: true, stdio: "ignore" });
	const pid = startedPid(child.pid, "sleeper");

	child.unref();
	fixtureGroups.add(pid);

	return { pid, pgid: pid };
}

export async function reapedIdentity() {
	const child = spawn(process.execPath, ["-e", ""], { detached: true, stdio: "ignore" });
	const pid = startedPid(child.pid, "short-lived");

	await new Promise<void>((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", () => resolve());
	});

	return { pid, pgid: pid };
}

interface OrphanedGroup extends FixtureIdentity {
	memberPid: number;
}

export async function startOrphanedGroup() {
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

	return { pid, pgid: pid, memberPid } satisfies OrphanedGroup;
}

function isMissingProcess(error: Error) {
	return "code" in error && error.code === "ESRCH";
}

export function killFixtureGroups() {
	for (const pgid of fixtureGroups) {
		try {
			process.kill(-pgid, "SIGKILL");
		} catch (error) {
			if (!(error instanceof Error && isMissingProcess(error))) throw error;
		}
	}

	fixtureGroups.clear();
}
