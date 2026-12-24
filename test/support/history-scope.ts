import { runningIds, type HistoryScope } from "../../src/observe/history/child-history-entries.ts";
import type { ChildStateSnapshot } from "../../src/child-state/child-state-sidecar.ts";
import { activeBranchLines, readHistoryIndex } from "../../src/observe/history/session-history-index.ts";
import { createTestDir } from "./fixture-kit.ts";
import { join } from "node:path";
import type { ObservationSession } from "./observation-sessions.ts";

export function historyScope(
	session: ObservationSession,
	state: Partial<ChildStateSnapshot> = {},
	options: { truncateLast?: boolean } = {},
) {
	const sessionFile = join(createTestDir(), "child.jsonl");
	session.write(sessionFile, options);
	const read = readHistoryIndex(sessionFile);

	if (read.kind !== "ok") throw new Error(`no history in ${sessionFile}`);

	return {
		index: read.index,
		active: activeBranchLines(read.index, state.branchMove),
		running: runningIds({ runningTools: state.runningTools ?? [] }),
		who: "a1b2",
		label: "auth-scout [a1b2]",
	} satisfies HistoryScope;
}
