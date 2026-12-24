import { childSessionFile, launchedTreeDirectory, messagingOff } from "../../launch/child-launch-env.ts";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getSessionCacheDir } from "../../cache-paths.ts";
import { claimRootOwnership, holdsRootOwnership, releaseRootOwnership, type RootGrant } from "./root-owner.ts";
import { readMemberRecords, ROOT_MEMBER_ID } from "./tree-directory.ts";
import { ownInboxPath, parentInboxSlot } from "../parent-inbox.ts";
import { isPidAlive } from "../../process/pid-liveness.ts";
import { type OwnMember, writeOwnRecord } from "./tree-membership.ts";

const TREE_FOLDER = "tree";

const TEMPORARY_TREE_PREFIX = "pi-subagents-tree-";

const TEMPORARY_TREE_RANDOM_BYTES = 8;

const PRIVATE_FOLDER_MODE = 0o700;

interface TopLevelTreeSlot {
	directory: string | undefined;
	own: OwnMember | undefined;
	joined: boolean;
	owner: { directory: string; grant: RootGrant } | undefined;
	otherOwner: number | undefined;
	temporary: string | undefined;
}

declare global {
	var piSubagentsTopLevelTreeV1: TopLevelTreeSlot | undefined;
}

function slot() {
	return (globalThis.piSubagentsTopLevelTreeV1 ??= {
		directory: undefined,
		own: undefined,
		joined: false,
		owner: undefined,
		otherOwner: undefined,
		temporary: undefined,
	});
}

export function resetTopLevelTreeForTest() {
	globalThis.piSubagentsTopLevelTreeV1 = undefined;
}

export function claimTopLevelSession() {
	const current = slot();
	const { directory, own, owner } = current;

	if (!directory || !own) return false;

	if (owner?.directory === directory && holdsRootOwnership(directory, owner.grant)) return true;
	const ownership = claimRootOwnership(directory, { pid: process.pid, alive: isPidAlive });

	if (!ownership.owned) {
		current.owner = undefined;
		current.otherOwner = ownership.pid;

		return false;
	}

	current.owner = { directory, grant: ownership.grant };
	current.otherOwner = undefined;
	becomeMember(directory, own);

	return true;
}

function becomeMember(directory: string, own: OwnMember) {
	const hasMembers = readMemberRecords(directory).length > 0;

	if (hasMembers) joinTree(directory, own);
	const inbox = parentInboxSlot();

	if (hasMembers || inbox.receiverWanted) inbox.startReceiver?.();
}

export function topLevelOwnershipRefusal() {
	if (!slot().directory || claimTopLevelSession()) return undefined;

	return `Refused: another live process (pid ${slot().otherOwner}) has this session open and owns its messages; send from that process.`;
}

function temporaryTree() {
	const current = slot();

	if (current.temporary === undefined) {
		const path = join(
			tmpdir(),
			`${TEMPORARY_TREE_PREFIX}${process.pid}-${randomBytes(TEMPORARY_TREE_RANDOM_BYTES).toString("hex")}`,
		);

		mkdirSync(path, { mode: PRIVATE_FOLDER_MODE });
		current.temporary = path;
	}

	return current.temporary;
}

function joinTree(directory: string, own: OwnMember) {
	if (slot().joined) return;
	writeOwnRecord(directory, own, "running");
	slot().joined = true;
}

export function bindTopLevelTree(ctx: ExtensionContext, env: NodeJS.ProcessEnv) {
	const current = slot();
	const sessionFile = ctx.sessionManager.getSessionFile() ?? undefined;

	const directory = sessionFile
		? join(getSessionCacheDir(ctx.cwd, ctx.sessionManager.getSessionId()), TREE_FOLDER)
		: temporaryTree();

	current.directory = directory;
	current.own = {
		id: ROOT_MEMBER_ID,
		name: "root",
		agent: undefined,
		inbox: ownInboxPath(sessionFile, env),
		parentInbox: undefined,
		sessionFile,
		cwd: ctx.cwd,
		messageTo: "all",
		messageFrom: "all",
	};
	current.joined = false;

	if (readMemberRecords(directory).length > 0 && claimTopLevelSession()) joinTree(directory, current.own);
}

export function topLevelTreeJoined() {
	return slot().joined;
}

export function topLevelTreeDirectory() {
	return slot().directory;
}

export function openTreeDirectory(env: NodeJS.ProcessEnv = process.env) {
	if (messagingOff(env)) return "";

	if (childSessionFile(env)) return launchedTreeDirectory(env) ?? "";
	const current = slot();

	if (!current.directory || !current.own) return "";

	if (!current.joined && claimTopLevelSession()) joinTree(current.directory, current.own);

	return current.directory;
}

export function leaveTopLevelTree(reason: "quit" | "reload" | "new" | "resume" | "fork") {
	const current = slot();

	if (reason === "reload") return;

	const { owner } = current;

	if (owner && holdsRootOwnership(owner.directory, owner.grant)) {
		if (current.joined && current.own) writeOwnRecord(owner.directory, current.own, "exited");
		releaseRootOwnership(owner.directory, owner.grant);
	}

	current.joined = false;
	current.owner = undefined;
	current.directory = undefined;

	if (reason === "quit" && current.temporary) {
		rmSync(current.temporary, { recursive: true, force: true });
		current.temporary = undefined;
	}
}
