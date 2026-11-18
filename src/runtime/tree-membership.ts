import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatMessageRule } from "../agents/message-rule-syntax.ts";
import { inboxPathForSession } from "../session/inbox.ts";
import { type MemberRecord, memberIdForInbox, writeMemberRecord } from "../session/tree-directory.ts";
import { isVerifierAttemptSession } from "../session/verifier-attempt-marker.ts";
import { readOwnMessageRules } from "./message-rules.ts";

export const PI_SUBAGENT_TREE_DIR = "PI_SUBAGENT_TREE_DIR";

export type OwnMember = Omit<MemberRecord, "state" | "pid" | "updatedAt">;

export function writeOwnRecord(directory: string, own: OwnMember, state: MemberRecord["state"]) {
	writeMemberRecord(directory, { ...own, state, pid: process.pid, updatedAt: Date.now() });
}

export function launchedTreeDirectory(env: NodeJS.ProcessEnv) {
	if (env.PI_SUBAGENT_DISABLE_MESSAGING === "1") return undefined;

	return env[PI_SUBAGENT_TREE_DIR] || undefined;
}

export function installChildTreeMembership(pi: ExtensionAPI, env: NodeJS.ProcessEnv) {
	const directory = launchedTreeDirectory(env);
	const sessionPath = env.PI_SUBAGENT_SESSION;
	const parentInbox = env.PI_SUBAGENT_PARENT_INBOX || undefined;

	if (!directory || !sessionPath || !parentInbox || isVerifierAttemptSession(sessionPath)) return undefined;
	const inbox = inboxPathForSession(sessionPath);
	const rules = readOwnMessageRules(env);
	const name = env.PI_SUBAGENT_NAME || "subagent";
	const agent = env.PI_SUBAGENT_AGENT || undefined;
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
