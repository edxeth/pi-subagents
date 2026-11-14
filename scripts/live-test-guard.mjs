import { openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import process from "node:process";

/**
 * One lock per user: a shared name in a shared temp dir would let another user's lock file (which this user can
 * neither read reliably nor remove) block every live run. PI_SUBAGENT_LIVE_LOCK_PATH overrides it.
 */
const LIVE_WINDOW_LOCK =
	process.env.PI_SUBAGENT_LIVE_LOCK_PATH ??
	join(tmpdir(), `pi-subagents-live-window-${process.getuid?.() ?? userInfo().username}.lock`);

export function requireLiveWindowOptIn(script) {
	if (process.env.PI_SUBAGENT_ALLOW_LIVE_WINDOWS === "1") return;
	throw new Error(
		`Refusing to run ${script} without PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1. ` +
			"This live test opens a test space in the running Herdr app.",
	);
}

function isPidAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;

	try {
		process.kill(pid, 0);

		return true;
	} catch {
		return false;
	}
}

/** Parsed lock payload, or throws when the file is missing or corrupt. */
function readLiveWindowLock() {
	return JSON.parse(readFileSync(LIVE_WINDOW_LOCK, "utf8"));
}

/**
 * EEXIST handler: refuses while a live holder is running (message and
 * `cause` are the diagnostic contract), and takes over a stale (dead pid)
 * or corrupt/unreadable lock by removing it so the caller retries.
 */
function refuseWhileLiveWindowHeld(script, createError) {
	let current;

	try {
		current = readLiveWindowLock();
	} catch {
		rmSync(LIVE_WINDOW_LOCK, { force: true });

		return;
	}

	if (!isPidAlive(current?.pid)) {
		rmSync(LIVE_WINDOW_LOCK, { force: true });

		return;
	}

	throw new Error(
		`Refusing to spawn another live terminal window while ${current?.script ?? "another live script"} is still running (pid ${current?.pid ?? "unknown"}).`,
		{ cause: createError },
	);
}

export function acquireLiveWindowLock(script) {
	while (true) {
		try {
			const fd = openSync(LIVE_WINDOW_LOCK, "wx");
			writeFileSync(
				fd,
				JSON.stringify({
					pid: process.pid,
					script,
					startedAt: new Date().toISOString(),
				}),
				"utf8",
			);

			return () => {
				try {
					rmSync(LIVE_WINDOW_LOCK, { force: true });
				} catch {}
			};
		} catch (error) {
			if (error?.code !== "EEXIST") throw error;

			refuseWhileLiveWindowHeld(script, error);
		}
	}
}
