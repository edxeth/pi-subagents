import { childSessionFile, launchedTreeDirectory, messagingOff } from "../../launch-contract/child-launch-env.ts";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getSessionCacheDir } from "../../cache-paths.ts";
import { claimRootOwnership, holdsRootOwnership, releaseRootOwnership, type RootGrant } from "./root-owner.ts";
import { readMemberRecords } from "./tree-directory.ts";
import { parentReceiverWanted, startParentReceiver } from "../parent-inbox.ts";
import { PRIVATE_FOLDER_MODE, temporaryFolderPath } from "../private-files.ts";
import { refused } from "../../text/refusal.ts";
import { isPidAlive } from "../../process/pid-liveness.ts";
import { type OwnMember, ownRecord, ownTreeMember, writeOwnRecord } from "./tree-membership.ts";

const TREE_FOLDER = "tree";

const TEMPORARY_TREE_PREFIX = "pi-subagents-tree-";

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

	if (hasMembers || parentReceiverWanted()) startParentReceiver();
}

export function claimTopLevelSessionToSend() {
	if (!slot().directory || claimTopLevelSession()) return undefined;

	return refused(
		`another live process (pid ${slot().otherOwner}) has this session open and owns its messages; send from that process.`,
	);
}

function temporaryTree() {
	const current = slot();

	if (current.temporary === undefined) {
		const path = temporaryFolderPath(TEMPORARY_TREE_PREFIX);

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

function joinTopLevelTree() {
	const { directory, own, joined } = slot();

	if (directory && own && !joined && claimTopLevelSession()) joinTree(directory, own);
}

export function bindTopLevelTree(ctx: ExtensionContext, env: NodeJS.ProcessEnv) {
	const current = slot();
	const sessionFile = ctx.sessionManager.getSessionFile() ?? undefined;

	const directory = sessionFile
		? join(getSessionCacheDir(ctx.cwd, ctx.sessionManager.getSessionId()), TREE_FOLDER)
		: temporaryTree();

	current.directory = directory;
	current.own = ownRecord(ownTreeMember(env, sessionFile), ctx.cwd);
	current.joined = false;

	if (readMemberRecords(directory).length > 0) joinTopLevelTree();
}

export function topLevelTreeJoined() {
	return slot().joined;
}

export function topLevelTreeDirectory() {
	return slot().directory;
}

export function ownTreeDirectory(env: NodeJS.ProcessEnv) {
	if (childSessionFile(env)) return launchedTreeDirectory(env);

	return messagingOff(env) ? undefined : topLevelTreeDirectory();
}

export function openTreeDirectory(env: NodeJS.ProcessEnv = process.env) {
	const directory = ownTreeDirectory(env);

	if (directory && directory === topLevelTreeDirectory()) joinTopLevelTree();

	return directory ?? "";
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
