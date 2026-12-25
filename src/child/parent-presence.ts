import { launchedParentInbox, launchedParentPid, launchedTreeDirectory } from "../launch/child-launch-env.ts";
import { rootOwnerPid } from "../messaging/tree/root-owner.ts";
import { readMemberRecords, ROOT_MEMBER_ID } from "../messaging/tree/tree-directory.ts";
import { isPidAlive } from "../process/pid-liveness.ts";

const PARENT_PRESENCE_POLL_MS = 2000;

const PARENT_GONE_READINGS = 2;

export function parentProcessGone(env: NodeJS.ProcessEnv) {
	const pid = launchedParentPid(env);

	if (pid === undefined) return false;

	try {
		process.kill(pid, 0);

		return false;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ESRCH") return true;

		if (error instanceof Error && "code" in error && error.code === "EPERM") return false;

		throw new Error(`Checking the parent process ${pid} failed: ${String(error)}`, { cause: error });
	}
}

export function parentSessionGone(
	directory: string | undefined,
	parentInbox: string | undefined,
	env: NodeJS.ProcessEnv,
) {
	const record =
		directory && parentInbox ? readMemberRecords(directory).find((member) => member.inbox === parentInbox) : undefined;

	if (!directory || !record) return parentProcessGone(env);

	if (record.state === "running" && isPidAlive(record.pid)) return false;

	if (record.id !== ROOT_MEMBER_ID) return true;
	const owner = rootOwnerPid(directory);

	return owner === undefined || !isPidAlive(owner);
}

export function launchedParentGone(env: NodeJS.ProcessEnv) {
	const directory = launchedTreeDirectory(env);
	const parentInbox = launchedParentInbox(env);

	return () => parentSessionGone(directory, parentInbox, env);
}

interface ParentPresenceWatch {
	stop(): void;
}

export function watchParentPresence(parentGone: () => boolean, onGone: () => void) {
	let readings = 0;

	const timer = setInterval(() => {
		let gone: boolean;

		try {
			gone = parentGone();
		} catch (error) {
			console.error(`pi-subagents: checking the parent's presence during the wait failed: ${String(error)}`);

			return;
		}

		if (!gone) {
			readings = 0;

			return;
		}

		readings += 1;

		if (readings < PARENT_GONE_READINGS) return;
		clearInterval(timer);
		onGone();
	}, PARENT_PRESENCE_POLL_MS);

	timer.unref();

	return { stop: () => clearInterval(timer) } satisfies ParentPresenceWatch;
}
