import {
	childAgent,
	childName,
	childSessionFile,
	launchedParentInbox,
	launchedTreeDirectory,
} from "../../launch-contract/child-launch-env.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatMessageRule } from "../../agents/message-rule-syntax.ts";
import { ownInboxPath } from "../parent-inbox.ts";
import { type MemberRecord, memberIdForInbox, ROOT_MEMBER_ID, writeMemberRecord } from "./tree-directory.ts";
import { ROOT_NAME, type TreeMember } from "./tree-view.ts";
import { isVerifierAttemptSession } from "../../session/verifier-attempt-marker.ts";
import { readOwnMessageRules } from "../message-rules.ts";

export type OwnMember = Omit<MemberRecord, "state" | "pid" | "updatedAt">;

export function ownTreeMember(env: NodeJS.ProcessEnv, sessionFile: string | undefined) {
	const launched = childSessionFile(env) !== undefined;
	const inbox = ownInboxPath(sessionFile, env);
	const { messageTo, messageFrom } = readOwnMessageRules(env);

	return {
		id: launched ? memberIdForInbox(inbox) : ROOT_MEMBER_ID,
		aliases: [],
		name: launched ? childName(env) : ROOT_NAME,
		agent: launched ? childAgent(env) : undefined,
		inbox,
		parentInbox: launched ? launchedParentInbox(env) : undefined,
		root: !launched,
		sessionFile,
		running: true,
		verifier: false,
		messageTo,
		messageFrom,
	} satisfies TreeMember;
}

export function ownRecord(self: ReturnType<typeof ownTreeMember>, cwd: string) {
	return {
		id: self.id,
		name: self.name,
		agent: self.agent,
		inbox: self.inbox,
		parentInbox: self.parentInbox,
		sessionFile: self.sessionFile,
		cwd,
		messageTo: formatMessageRule(self.messageTo),
		messageFrom: formatMessageRule(self.messageFrom),
	} satisfies OwnMember;
}

export function writeOwnRecord(directory: string, own: OwnMember, state: MemberRecord["state"]) {
	writeMemberRecord(directory, { ...own, state, pid: process.pid, updatedAt: Date.now() });
}

export function installChildTreeMembership(pi: ExtensionAPI, env: NodeJS.ProcessEnv) {
	const directory = launchedTreeDirectory(env);
	const sessionPath = childSessionFile(env);

	if (!directory || !sessionPath || !launchedParentInbox(env) || isVerifierAttemptSession(sessionPath)) {
		return undefined;
	}

	const self = ownTreeMember(env, sessionPath);
	let own: OwnMember | undefined;

	pi.on("session_start", (_event, ctx) => {
		own = ownRecord({ ...self, sessionFile: ctx.sessionManager.getSessionFile() ?? undefined }, ctx.cwd);
		writeOwnRecord(directory, own, "running");
	});

	pi.on("session_shutdown", (event) => {
		if (event.reason === "quit" && own) writeOwnRecord(directory, own, "exited");
	});

	return directory;
}
