/**
 * Teardown for live scripts that own a temporary root holding a credentials
 * copy, detached Pi processes, and terminal surfaces (child-worktree live
 * scripts). One path serves normal completion and SIGINT, SIGTERM and SIGHUP
 * (a closed terminal; see registerSignalCleanup for how each signal ends):
 *
 * 1. close the tracked surfaces through the caller's closer;
 * 2. discover every owned process BEFORE the first stop signal: members of the
 *    process groups this script spawned, processes whose arguments name the
 *    temporary root (a unique mkdtemp path that every Pi parent and child of
 *    the run carries in its session paths), and all their descendants by
 *    parent chain. Each is retained as an identity (pid plus start time), so
 *    a descendant stays owned after its owner exits and it is reparented,
 *    and a reused pid is never mistaken for it;
 * 3. SIGTERM, a bounded wait, SIGKILL for survivors, a bounded wait, with a
 *    rediscovery of newly started owned processes on every poll;
 * 4. delete the root only when every retained identity is proven stopped.
 *
 * Any failure, including an unexpected error such as a failing process
 * listing, keeps the root (no stop proof), removes the credential copies,
 * and is returned as a failure text that names the kept root.
 */

import { execFileSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { pollUntil } from "./live-test-poll.mjs";

/** How long owned processes get to exit after SIGTERM before SIGKILL. */
const TERM_GRACE_MS = 10_000;

/** How long owned processes get to disappear after SIGKILL. */
const KILL_GRACE_MS = 5_000;

const POLL_INTERVAL_MS = 200;

/** Conventional exit codes for a process ended by a signal: 128 + signal number. */
const SIGNAL_EXIT_CODES = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };

/** The files copyLiveConfig copies into a live config root; any of them can hold credentials. */
export const CREDENTIAL_FILES = ["auth.json", "settings.json", "models.json", "mcp.json"];

/** Signal a process or (negative id) a process group; one that is already gone is the outcome the caller wants. */
function signalProcess(id, signal) {
	try {
		process.kill(id, signal);

		return null;
	} catch (error) {
		if (error.code === "ESRCH") return null;

		return `signal ${signal} to ${id < 0 ? `process group ${-id}` : `process ${id}`} failed: ${error.message}`;
	}
}

/** Whether a process (or, negative id, any member of a process group) exists. A permission error means it exists. */
function exists(id) {
	try {
		process.kill(id, 0);

		return true;
	} catch (error) {
		return error.code !== "ESRCH";
	}
}

/**
 * The process table: pid, ppid, pgid, state, start time, arguments. The C
 * locale makes lstart print the same fixed form ("Sat Oct 24 11:30:46 2026")
 * on Linux and macOS. Throws when ps cannot run: no listing, no stop proof.
 */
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

/** This runner and its ancestors: never signalled, even when an argument names the root. */
function selfAndAncestors(table) {
	const byPid = new Map(table.map((row) => [row.pid, row]));
	const protectedPids = new Set();

	for (let pid = process.pid; pid > 1 && !protectedPids.has(pid); pid = byPid.get(pid)?.ppid ?? 0) {
		protectedPids.add(pid);
	}

	return protectedPids;
}

const identityKey = (row) => `${row.pid}@${row.start}`;

/**
 * Add every owned process of the current table to retained: tracked-group
 * members, processes naming the root, and descendants (by parent chain) of
 * any retained identity that is still the same process. Zombies are already
 * stopped and are not retained. Exported (with stillRunning) as the seam the
 * offline regression drives with a simulated table.
 *
 * The parent chain starts only from retained identities whose pid AND start
 * time match a live row of this table: a retained pid with another start time
 * is a dead process whose pid was reused, and the reusing process's children
 * are not owned.
 */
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

/** Retained identities that still run: the same pid with the same start time, not a zombie. */
export function stillRunning(retained, table) {
	const live = new Set(table.filter((row) => !row.zombie).map(identityKey));

	return [...retained.values()].filter((identity) => live.has(identityKey(identity)));
}

/** Signal each retained identity that still runs (revalidated against a fresh table just before). */
function signalRunning(retained, table, signal) {
	return stillRunning(retained, table)
		.map((identity) => signalProcess(identity.pid, signal))
		.filter((failure) => failure !== null);
}

/**
 * Stop every owned process: discover, SIGTERM, wait, SIGKILL, wait. Throws
 * when the process table cannot be read. Returns { failures, survivors }.
 */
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

				// A process that started after the signal was sent gets the same signal now.
				if (retained.size > before) failures.push(...signalRunning(retained, table, signal));

				return stillRunning(retained, table).length === 0 ? true : undefined;
			},
			{ timeoutMs: graceMs, intervalMs: POLL_INTERVAL_MS },
		);

		if (stopped === true) return { failures, survivors: [] };
	}

	return { failures, survivors: stillRunning(retained, processTable()) };
}

/**
 * Stop one process group this script spawned: SIGTERM, a bounded wait,
 * SIGKILL. Resolves to null once the group is empty, else to a failure text.
 */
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

/** Remove the credential copies; returns failure texts. Runs on every failed teardown. */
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

/** The installed listener per signal; empty while no cleanup is registered. */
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

/**
 * End the process for the signal that started the cleanups. SIGHUP is raised
 * again once no listener is left, so the process dies of it as an unhandled
 * hangup would; it exits 129 when another module still listens for it.
 */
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

	// A closed terminal leaves stdout and stderr unwritable: an unhandled write error would crash the teardown.
	if (signal === "SIGHUP") {
		for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});
	}

	console.error(`received ${signal}: running live-test teardown`);

	// Newest first: a temporary root is torn down before the lock that guarded its creation is released.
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

/**
 * Register a cleanup for SIGINT, SIGTERM and SIGHUP. It may return failure
 * texts. Returns the unregister function; call it once the cleanup ran
 * normally. The first signal runs every registered cleanup once, newest
 * first, and later signals are ignored; then SIGINT exits 130, SIGTERM exits
 * 143, and SIGHUP ends the process killed by SIGHUP (see exitForSignal). The
 * listeners stay installed only while a cleanup is registered, so a process
 * with none left ends on a signal by its default action.
 */
export function registerSignalCleanup(cleanup) {
	installSignalListeners();
	activeCleanups.add(cleanup);

	return () => {
		activeCleanups.delete(cleanup);

		// During a signal's cleanups the listeners stay, so a second signal cannot cut the teardown short.
		if (activeCleanups.size === 0 && !signalled) removeSignalListeners();
	};
}

/**
 * The teardown of one temporary root. trackGroup records a spawned process
 * group, trackSurface a terminal surface; closeSurfaces(surfaces) closes them
 * and returns failure texts. run() is idempotent and resolves to failure
 * texts, never rejects. A failed run sets a non-zero exit code and stays
 * registered for signals, so it is never mistaken for a completed cleanup.
 */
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

		// No proven stop or a failed removal: the root stays, but never with its credential copies.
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
		/** Close the surfaces tracked so far (end of one scenario); returns failure texts. */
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
