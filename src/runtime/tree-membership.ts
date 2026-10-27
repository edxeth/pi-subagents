import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatMessageRule } from "../agents/message-rule-syntax.ts";
import { inboxPathForSession } from "../session/inbox.ts";
import { type MemberRecord, memberIdForInbox, writeMemberRecord } from "../session/tree-directory.ts";
import { isVerifierAttemptSession } from "../session/verifier-attempt-marker.ts";
import { readOwnMessageRules } from "./message-rules.ts";

/**
 * A member's own record in the tree directory (ADR 0006, "Identity"; ticket
 * 12). The member's runtime writes it when its state changes: at every
 * session start (launch, resume, the timeout wrap-up restart, a reload) as
 * running, and at the quit of its process as exited. No heartbeat: a record
 * whose process is gone reads as exited (`tree-members.ts`).
 *
 * A subagent finds the directory in `PI_SUBAGENT_TREE_DIR`, which its launch,
 * resume and wrap-up set (`tree-identity.ts` in the launching process). An
 * `llm-as-a-verifier` attempt never writes one: attempts stay independent, so
 * they never appear in the directory. Messaging off
 * (`PI_SUBAGENT_DISABLE_MESSAGING=1`) writes nothing.
 *
 * Typebox-free: the child extension graph installs it.
 */

export const PI_SUBAGENT_TREE_DIR = "PI_SUBAGENT_TREE_DIR";

/** What a member writes about itself besides its state. */
export type OwnMember = Omit<MemberRecord, "state" | "pid" | "updatedAt">;

export function writeOwnRecord(directory: string, own: OwnMember, state: MemberRecord["state"]): void {
	writeMemberRecord(directory, { ...own, state, pid: process.pid, updatedAt: Date.now() });
}

/** The tree directory a subagent's launch passed; undefined outside a tree or with messaging off. */
export function launchedTreeDirectory(env: NodeJS.ProcessEnv): string | undefined {
	if (env.PI_SUBAGENT_DISABLE_MESSAGING === "1") return undefined;

	return env[PI_SUBAGENT_TREE_DIR] || undefined;
}

/**
 * Install the subagent's own record writer and return the directory, or
 * undefined when this child keeps no record: messaging off, no directory
 * passed, a verifier attempt, or a launch that named no parent inbox (the
 * record could not place it in the tree).
 */
export function installChildTreeMembership(pi: ExtensionAPI, env: NodeJS.ProcessEnv): string | undefined {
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
			// A no-session child reports no file: nothing can resume it.
			sessionFile: ctx.sessionManager.getSessionFile() ?? undefined,
			cwd: ctx.cwd,
			messageTo: formatMessageRule(rules.messageTo),
			messageFrom: formatMessageRule(rules.messageFrom),
		};
		writeOwnRecord(directory, own, "running");
	});

	// A reload keeps the process; only its quit ends the member's run.
	pi.on("session_shutdown", (event) => {
		if (event.reason === "quit" && own) writeOwnRecord(directory, own, "exited");
	});

	return directory;
}
