import { moduleAbortController } from "../../src/runtime/state.ts";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	ExtensionRecorder,
	extensionContext,
	it,
	join,
	mkdirSync,
	resetSubagentStateForTest,
	subagentsExtension,
	writeFileSync,
} from "../support/index.ts";

void describe("cache warming across cached extension factories", () => {
	afterEach(() => resetSubagentStateForTest());
	void it("a previous parent's module shutdown does not disable the replacement parent's warmer", () => {
		const dir = createTestDir();
		mkdirSync(join(dir, "agents"), { recursive: true });
		writeFileSync(join(dir, "agents", "worker.md"), "---\nname: worker\ndescription: Offline fixture\n---\nWorker.");
		process.env.PI_CODING_AGENT_DIR = dir;
		moduleAbortController.abort();

		const recorder = new ExtensionRecorder();
		const ctx = extensionContext();

		try {
			subagentsExtension(recorder);
			// Only the cache lifecycle handles model_select; the needs-attention alerts handle agent_before_settle too.
			assert.equal(
				recorder.handlers.get("model_select")?.length,
				1,
				"the fresh factory must retain its cache lifecycle handlers",
			);
		} finally {
			// Cache handlers run before the main shutdown handler by contract.
			if (recorder.handlers.get("model_select")?.length) {
				recorder.emitFirst({ type: "session_shutdown", reason: "new" }, ctx, 2);
			}
		}
	});
});
