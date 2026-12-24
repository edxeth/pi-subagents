import { launchedParentInbox, launchedTreeDirectory } from "../launch/child-launch-env.ts";
import { rootOwnerPid } from "../messaging/tree/root-owner.ts";
import { readMemberRecords, ROOT_MEMBER_ID } from "../messaging/tree/tree-directory.ts";
import { parentProcessGone } from "./parent-process.ts";
import { isPidAlive } from "../process/pid-liveness.ts";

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
