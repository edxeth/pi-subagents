import { execFileSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { pollUntil } from "./live-test-poll.mjs";

const TERM_GRACE_MS = 10_000;

const KILL_GRACE_MS = 5_000;

const POLL_INTERVAL_MS = 200;

const SIGNAL_EXIT_CODES = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };

export const CREDENTIAL_FILES = ["auth.json", "settings.json", "models.json", "mcp.json"];

function signalProcess(id, signal) {
	try {
		process.kill(id, signal);

		return null;
	} catch (error) {
		if (error.code === "ESRCH") return null;

		return `signal ${signal} to ${id < 0 ? `process group ${-id}` : `process ${id}`} failed: ${error.message}`;
	}
}

function exists(id) {
	try {
		process.kill(id, 0);

		return true;
	} catch (error) {
		return error.code !== "ESRCH";
	}
}

const PS_LINE = /^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d+:\d+:\d+\s+\d{4})(?:\s+(.*))?$/;

function processTable() {
	const output = execFileSync("ps", ["-A", "-o", "pid=,ppid=,pgid=,stat=,lstart=,args="], {
		encoding: "utf8",
		env: { ...process.env, LC_ALL: "C" },
	});

	return output
		.split("\n")
		.map((line) => line.trim().match(PS_LINE))
		.filter(Boolean)
		.map((match) => ({
			pid: Number(match[1]),
			ppid: Number(match[2]),
			pgid: Number(match[3]),
			zombie: match[4].startsWith("Z"),
			start: match[5].replaceAll(/\s+/g, " "),
			args: match[6] ?? "",
		}));
}

function selfAndAncestors(table) {
	const byPid = new Map(table.map((row) => [row.pid, row]));
	const protectedPids = new Set();

	for (let pid = process.pid; pid > 1 && !protectedPids.has(pid); pid = byPid.get(pid)?.ppid ?? 0) {
		protectedPids.add(pid);
	}

	return protectedPids;
}

const identityKey = (row) => `${row.pid}@${row.start}`;

export function discoverOwned(root, groups, retained, table) {
	const excluded = selfAndAncestors(table);
	const liveKeys = new Set(table.filter((row) => !row.zombie).map(identityKey));

	const ownedPids = new Set(
		[...retained.values()].flatMap((identity) => (liveKeys.has(identityKey(identity)) ? [identity.pid] : [])),
	);

	const isCandidate = (row) => !row.zombie && !excluded.has(row.pid);

	const retain = (row) => {
		retained.set(identityKey(row), { pid: row.pid, pgid: row.pgid, start: row.start, args: row.args });
		ownedPids.add(row.pid);
	};

	for (const row of table) {
		if (isCandidate(row) && (groups.has(row.pgid) || row.args.includes(root))) retain(row);
	}

	let grew = true;

	while (grew) {
		grew = false;

		for (const row of table) {
			if (isCandidate(row) && ownedPids.has(row.ppid) && !retained.has(identityKey(row))) {
				retain(row);
				grew = true;
			}
		}
	}
}

export function stillRunning(retained, table) {
	const live = new Set(table.filter((row) => !row.zombie).map(identityKey));

	return [...retained.values()].filter((identity) => live.has(identityKey(identity)));
}

function signalRunning(retained, table, signal) {
	return stillRunning(retained, table)
		.map((identity) => signalProcess(identity.pid, signal))
		.filter((failure) => failure !== null);
}

async function stopOwned(root, groups) {
	const retained = new Map();
	const failures = [];
	let table = processTable();
	discoverOwned(root, groups, retained, table);

	for (const [signal, graceMs] of [
		["SIGTERM", TERM_GRACE_MS],
		["SIGKILL", KILL_GRACE_MS],
	]) {
		failures.push(...signalRunning(retained, table, signal));

		// oxlint-disable-next-line no-await-in-loop -- each escalation step waits for the previous one
		const stopped = await pollUntil(
			() => {
				table = processTable();
				const before = retained.size;
				discoverOwned(root, groups, retained, table);

				if (retained.size > before) failures.push(...signalRunning(retained, table, signal));

				return stillRunning(retained, table).length === 0 ? true : undefined;
			},
			{ timeoutMs: graceMs, intervalMs: POLL_INTERVAL_MS },
		);

		if (stopped === true) return { failures, survivors: [] };
	}

	return { failures, survivors: stillRunning(retained, processTable()) };
}

export async function stopProcessGroup(pgid, label) {
	const termFailure = signalProcess(-pgid, "SIGTERM");

	if (termFailure) return `${label}: ${termFailure}`;
	const isGone = () => (exists(-pgid) ? undefined : true);

	if ((await pollUntil(isGone, { timeoutMs: TERM_GRACE_MS, intervalMs: POLL_INTERVAL_MS })) === true) return null;
	const killFailure = signalProcess(-pgid, "SIGKILL");

	if (killFailure) return `${label}: ${killFailure}`;

	if ((await pollUntil(isGone, { timeoutMs: KILL_GRACE_MS, intervalMs: POLL_INTERVAL_MS })) === true) return null;

	return `${label}: process group ${pgid} still has members after SIGTERM and SIGKILL`;
}

function removeCredentialCopies(configDir) {
	const failures = [];

	for (const name of CREDENTIAL_FILES) {
		const path = join(configDir, name);

		try {
			rmSync(path, { force: true });

			if (existsSync(path)) failures.push(`the credential copy ${path} still exists after removal`);
		} catch (error) {
			failures.push(`removing the credential copy ${path} failed: ${error.message}`);
		}
	}

	return failures;
}

const activeCleanups = new Set();

const signalListeners = new Map();

let signalled = false;

function installSignalListeners() {
	if (signalListeners.size > 0) return;

	for (const signal of Object.keys(SIGNAL_EXIT_CODES)) {
		const listener = () => void runCleanupsAndExit(signal);
		signalListeners.set(signal, listener);
		process.on(signal, listener);
	}
}

function removeSignalListeners() {
	for (const [signal, listener] of signalListeners) process.off(signal, listener);
	signalListeners.clear();
}

function exitForSignal(signal) {
	removeSignalListeners();

	if (signal === "SIGHUP" && process.listenerCount("SIGHUP") === 0) {
		process.kill(process.pid, "SIGHUP");

		return;
	}

	process.exit(SIGNAL_EXIT_CODES[signal]);
}

async function runCleanupsAndExit(signal) {
	if (signalled) return;
	signalled = true;

	if (signal === "SIGHUP") {
		for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});
	}

	console.error(`received ${signal}: running live-test teardown`);

	for (const cleanup of [...activeCleanups].toReversed()) {
		try {
			// oxlint-disable-next-line no-await-in-loop -- teardowns run one after another, newest first
			const failures = await cleanup();

			for (const failure of failures ?? []) console.error(`teardown: ${failure}`);
		} catch (error) {
			console.error(`teardown failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
		}
	}

	exitForSignal(signal);
}

export function registerSignalCleanup(cleanup) {
	installSignalListeners();
	activeCleanups.add(cleanup);

	return () => {
		activeCleanups.delete(cleanup);

		if (activeCleanups.size === 0 && !signalled) removeSignalListeners();
	};
}

export function createRootTeardown({ tmpRoot, configDir, removeRoot, closeSurfaces = async () => [] }) {
	const groups = new Set();
	let surfaces = [];
	let result = null;

	const closeTracked = async () => {
		const pending = surfaces;
		surfaces = [];

		return pending.length === 0 ? [] : closeSurfaces(pending);
	};

	const runSteps = async () => {
		const failures = [];

		try {
			failures.push(...(await closeTracked()));
		} catch (error) {
			failures.push(`closing the tracked surfaces failed: ${error.message}`);
		}

		let stop;

		try {
			stop = await stopOwned(tmpRoot, groups);
		} catch (error) {
			failures.push(`stopping the owned processes failed, so no stop is proven: ${error.message}`);

			return { failures, removable: false };
		}

		failures.push(...stop.failures);

		if (stop.survivors.length > 0) {
			failures.push(`owned processes survived SIGTERM and SIGKILL: ${JSON.stringify(stop.survivors)}`);
		}

		return { failures, removable: stop.survivors.length === 0 };
	};

	const runOnce = async () => {
		const { failures, removable } = await runSteps();

		if (removable) {
			try {
				removeRoot();

				if (!existsSync(tmpRoot)) return failures;
				failures.push(`${tmpRoot} still exists after its removal`);
			} catch (error) {
				failures.push(`removing ${tmpRoot} failed: ${error.message}`);
			}
		}

		failures.push(...removeCredentialCopies(configDir), `kept ${tmpRoot} with its credential copies removed`);

		return failures;
	};

	const teardown = {
		trackGroup(pgid) {
			groups.add(pgid);
		},
		trackSurface(surface) {
			surfaces.push(surface);
		},
		closeTrackedSurfaces: closeTracked,
		run() {
			result ??= runOnce().then((failures) => {
				if (failures.length === 0) {
					unregister();
				} else {
					process.exitCode = 1;
				}

				return failures;
			});

			return result;
		},
	};

	const unregister = registerSignalCleanup(() => teardown.run());

	return teardown;
}
