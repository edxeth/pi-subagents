import {
	childAgent,
	childName,
	childSessionFile,
	launchedParentInbox,
	launchedTreeDirectory,
} from "../../launch/child-launch-env.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatMessageRule } from "../../agents/message-rule-syntax.ts";
import { inboxPathForSession } from "../inbox.ts";
import { type MemberRecord, memberIdForInbox, writeMemberRecord } from "./tree-directory.ts";
import { isVerifierAttemptSession } from "../../vf/run/verifier-attempt-marker.ts";
import { readOwnMessageRules } from "../message-rules.ts";

export type OwnMember = Omit<MemberRecord, "state" | "pid" | "updatedAt">;

export function writeOwnRecord(directory: string, own: OwnMember, state: MemberRecord["state"]) {
	writeMemberRecord(directory, { ...own, state, pid: process.pid, updatedAt: Date.now() });
}

export function installChildTreeMembership(pi: ExtensionAPI, env: NodeJS.ProcessEnv) {
	const directory = launchedTreeDirectory(env);
	const sessionPath = childSessionFile(env);
	const parentInbox = launchedParentInbox(env);

	if (!directory || !sessionPath || !parentInbox || isVerifierAttemptSession(sessionPath)) return undefined;
	const inbox = inboxPathForSession(sessionPath);
	const rules = readOwnMessageRules(env);
	const name = childName(env);
	const agent = childAgent(env);
	let own: OwnMember | undefined;

	pi.on("session_start", (_event, ctx) => {
		own = {
			id: memberIdForInbox(inbox),
			name,
			agent,
			inbox,
			parentInbox,
			sessionFile: ctx.sessionManager.getSessionFile() ?? undefined,
			cwd: ctx.cwd,
			messageTo: formatMessageRule(rules.messageTo),
			messageFrom: formatMessageRule(rules.messageFrom),
		};
		writeOwnRecord(directory, own, "running");
	});

	pi.on("session_shutdown", (event) => {
		if (event.reason === "quit" && own) writeOwnRecord(directory, own, "exited");
	});

	return directory;
}
