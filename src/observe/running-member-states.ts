import { readChildStateSidecar } from "../child-state/child-state-sidecar.ts";
import type { MemberState } from "../jobs/overlay/jobs-tree.ts";
import { type TreeMember, treePath } from "../messaging/tree/tree-view.ts";
import { isPidAlive } from "../process/pid-liveness.ts";
import { stateHealth } from "./child-state-health.ts";
import { loadObserverTree, observedMember } from "./observable-descendants.ts";

function byCodePoint(a: string, b: string) {
	return a < b ? -1 : a > b ? 1 : 0;
}

// WARNING: the walk crosses finished members (a child can outlive its parent) but lists running ones only, with the health check subagent_status uses.
export function runningMemberStates(env: NodeJS.ProcessEnv, sessionFile: string | undefined) {
	const tree = loadObserverTree(env, sessionFile, new Map());

	if (!tree) return [];
	const members = tree.view.members.filter((member) => !member.verifier);
	const out: MemberState[] = [];

	const visit = (
		parent: TreeMember,
		depth: number,
		via: { memberId: string; name: string; running: boolean } | undefined,
		path: readonly string[],
	) => {
		const children = members
			.filter((candidate) => candidate.parentInbox === parent.inbox && candidate.id !== parent.id)
			.toSorted((a, b) => byCodePoint(a.name, b.name) || byCodePoint(a.id, b.id));

		for (const member of children) {
			const branch = via ?? { memberId: member.id, name: member.name, running: member.running };
			const memberPath = [...path, member.name];

			if (!member.running) {
				visit(member, depth, branch, memberPath);
				continue;
			}

			const observed = observedMember(tree, member);

			if (observed !== undefined) {
				const health = stateHealth(observed, readChildStateSidecar(observed.sessionFile), {
					isProcessAlive: isPidAlive,
				});

				if (health.kind !== "unknown") {
					const owner = {
						kind: "member",
						memberId: member.id,
						name: member.name,
						agent: member.agent,
						depth,
						path: memberPath,
						address: treePath(tree.view.members, member) ?? member.name,
						sessionFile: observed.sessionFile,
						via: branch,
						lastKnown: health.kind === "stale" ? health.reason : undefined,
						inbox: member.inbox,
					} satisfies MemberState["owner"];

					out.push({ owner, state: health.state });
				}
			}

			visit(member, depth + 1, branch, memberPath);
		}
	};

	visit(tree.view.self, 1, undefined, []);

	return out;
}
