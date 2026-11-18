import { getEventListeners } from "node:events";
import { mock } from "node:test";
import { assert, createTestDir, it, join, rmSync, writeFileSync } from "../support/index.ts";
import { extensionContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { subagentDoneExtension } from "../support/project.ts";
import { assistantMessage } from "./agent-loop-messages.ts";
import { agentEndEvent, sessionBeforeCompactEvent, sessionShutdownEvent } from "./extension-events.ts";

void it("releases the recovery callback after a retained compaction signal aborts", () => {
	const dir = createTestDir();
	const sessionFile = join(dir, "child.jsonl");
	writeFileSync(sessionFile, "");
	process.env.PI_SUBAGENT_SESSION = sessionFile;
	process.env.PI_SUBAGENT_AUTO_EXIT = "1";

	mock.timers.enable({ apis: ["setTimeout", "setInterval"] });

	const recorder = new ExtensionRecorder();
	let shutdowns = 0;

	const ctx = extensionContext({
		shutdown: () => {
			shutdowns += 1;
		},
	});

	subagentDoneExtension(recorder.api);

	try {
		recorder.emit(
			agentEndEvent([assistantMessage("error", "Your input exceeds the context window of this model")]),
			ctx,
		);
		const controller = new AbortController();
		// The public signal may remain reachable in another extension after abort.
		const retainedSignal = controller.signal;
		recorder.emit(sessionBeforeCompactEvent(retainedSignal), ctx);
		assert.equal(getEventListeners(retainedSignal, "abort").length, 1);

		controller.abort();
		mock.timers.tick(1);

		assert.equal(shutdowns, 1);
		assert.equal(getEventListeners(retainedSignal, "abort").length, 0);
	} finally {
		recorder.emit(sessionShutdownEvent(), ctx);
		mock.timers.reset();
		rmSync(dir, { recursive: true, force: true });
	}
});
