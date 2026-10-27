import { afterEach } from "node:test";
import { removeTemporaryInbox } from "../../src/runtime/parent-inbox.ts";

/**
 * Tree messaging keeps per-process state in `globalThis` slots so it
 * survives `/reload` (`src/runtime/parent-inbox.ts`,
 * `src/runtime/message-family.ts`). Every test runs in one process, so a test
 * that launched a child would otherwise leave the next test's top-level
 * session starting its receiver at session start, and a private temporary
 * inbox in `os.tmpdir()`.
 */
afterEach(() => {
	removeTemporaryInbox();
	globalThis.piSubagentsParentInboxV1 = undefined;
	globalThis.piSubagentsMessageFamilyV1 = undefined;
	// The stopped state and the run count live here; a receiver installed by the next test starts with a fresh slot.
	globalThis.piSubagentsMessageReceiverV1 = undefined;
	// A child's open question (`src/runtime/open-question.ts`); a new child process starts with none.
	globalThis.piSubagentsOpenQuestionV1 = undefined;
});
