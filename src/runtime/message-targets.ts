import { isVerifierAttemptSession } from "../session/verifier-attempt-marker.ts";
import type { CompletedSubagentResult, RunningSubagent } from "../types.ts";

/**
 * Which running direct child a parent's `subagent_message` addresses: an id,
 * a unique name, or a unique name in another case, like `findRunningSubagent`.
 * Every refusal tells the model what it can do instead (ADR 0006, "Receipts":
 * refused). Addresses beyond the parent's own children (`parent`, `root`, tree
 * paths) arrive with tickets 04 and 12.
 */

/** At most this many candidates in a refusal (ADR 0006: a bounded list, at most 20 entries). */
const CANDIDATE_LIST_LIMIT = 20;

export type ChildTarget = { child: RunningSubagent; refusal?: undefined } | { child?: undefined; refusal: string };

function listChildren(children: readonly RunningSubagent[]): string {
	const shown = children.slice(0, CANDIDATE_LIST_LIMIT).map((child) => `${child.name} (${child.id})`);
	const hidden = children.length - shown.length;

	return hidden > 0 ? `${shown.join(", ")}, and ${hidden} more` : shown.join(", ");
}

function isVerifierTarget(child: RunningSubagent): boolean {
	return (
		child.verifiedRunDir !== undefined ||
		child.launchMetadata?.verifierRun !== undefined ||
		isVerifierAttemptSession(child.sessionFile)
	);
}

function checked(child: RunningSubagent): ChildTarget {
	if (!isVerifierTarget(child)) return { child };

	return {
		refusal: `Refused: ${child.name} (${child.id}) is part of an llm-as-a-verifier run; its attempts stay independent and take no messages.`,
	};
}

function byName(to: string, children: readonly RunningSubagent[]): ChildTarget | undefined {
	for (const sameName of [
		children.filter((child) => child.name === to),
		children.filter((child) => child.name.toLowerCase() === to.toLowerCase()),
	]) {
		if (sameName.length === 1) return checked(sameName[0]);

		if (sameName.length > 1) {
			return {
				refusal: `Refused: "${to}" names ${sameName.length} running children; use an id: ${listChildren(sameName)}.`,
			};
		}
	}

	return undefined;
}

export function resolveChildTarget(
	address: string,
	running: Iterable<RunningSubagent>,
	completed: Iterable<CompletedSubagentResult>,
): ChildTarget {
	const to = address.trim();
	const children = [...running];
	const byId = children.find((child) => child.id === to);

	if (byId) return checked(byId);
	const named = byName(to, children);

	if (named) return named;
	const ended = [...completed].find((result) => result.id === to || result.name === to);

	if (ended?.noSession) {
		return {
			refusal: `Refused: ${ended.name} (${ended.id}) has ended, so no message reaches it. It ran with no-session and kept no session file, so it cannot be resumed; launch a new subagent and put the message in its task.`,
		};
	}

	if (ended) {
		const where = ended.sessionFile ? `sessionFile ${ended.sessionFile}` : "its session file";

		return {
			refusal: `Refused: ${ended.name} (${ended.id}) has ended, so no message reaches it. Use subagent_resume with ${where} and put the message in its task.`,
		};
	}

	if (children.length === 0) {
		return { refusal: `Refused: "${to}" is not one of your running children, and you have no running children.` };
	}

	return { refusal: `Refused: "${to}" is not one of your running children. You can reach: ${listChildren(children)}.` };
}
