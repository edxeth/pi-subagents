import { randomUUID } from "node:crypto";
import { agentTag } from "../agents/agent-tag.ts";
import type { ChildStateSnapshot } from "../child-state/child-state-sidecar.ts";
import type { MessageKind } from "../messaging/inbox.ts";
import { subagentMessageCall } from "../text/subagent-call-text.ts";
import { SUBAGENT_KILL_TOOL_NAME, SUBAGENT_RESUME_TOOL_NAME } from "../tools/tool-names.ts";
import type { RunningSubagent } from "../types.ts";
import type { IdleAlertChain, SilenceClock } from "./idle-alerts.ts";

export const STOP_AND_RESUME = `stop it with ${SUBAGENT_KILL_TOOL_NAME}, then ${SUBAGENT_RESUME_TOOL_NAME} it with guidance`;

export interface AlertedChildDetails {
	alertId: string;
	id: string;
	name: string;
	agent?: string;
	sessionFile: string;
	generation: string;
}

export function alertedChildDetails(child: RunningSubagent, state: ChildStateSnapshot) {
	const details: AlertedChildDetails = {
		alertId: randomUUID(),
		id: child.id,
		name: child.name,
		sessionFile: child.sessionFile,
		generation: state.generation,
	};

	if (child.agent) details.agent = child.agent;

	return details;
}

// WARNING: the child's recorder issues a new generation at each session start, so a resumed or reloaded child is alerted on afresh.
export function alertKey(child: RunningSubagent, state: ChildStateSnapshot, ...subject: string[]) {
	return [child.sessionFile, state.generation, ...subject].join("\n");
}

export function childTitle(child: RunningSubagent) {
	return `Subagent ${child.name} [${child.id}]${child.agent ? ` ${agentTag(child.agent)}` : ""}`;
}

export function messageCall(child: RunningSubagent, kind: MessageKind, message: string) {
	return subagentMessageCall({ to: child.id, kind, message: `<${message}>` });
}

export interface SilentChild {
	child: RunningSubagent;
	state: ChildStateSnapshot;
	clock: SilenceClock;
	limitMs: number;
	chainOf(...subject: string[]): IdleAlertChain;
	canMessage: boolean;
	now: number;
}
