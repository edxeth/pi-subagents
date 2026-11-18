import { moduleAbortController } from "../state.ts";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	it,
	join,
	mkdirSync,
	writeFileSync,
} from "../../../test/support/index.ts";
import { extensionContext } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";
import { resetSubagentStateForTest, subagentsExtension } from "../../../test/support/project.ts";

function settleHandlers(recorder: ExtensionRecorder): number {
	return recorder.handlers.get("agent_before_settle")?.length ?? 0;
}

void describe("cache warming across cached extension factories", () => {
	afterEach(() => resetSubagentStateForTest());
	void it("a previous parent's module shutdown does not disable the replacement parent's warmer", () => {
		const dir = createTestDir();
		mkdirSync(join(dir, "agents"), { recursive: true });
		writeFileSync(join(dir, "agents", "worker.md"), "---\nname: worker\ndescription: Offline fixture\n---\nWorker.");
		process.env.PI_CODING_AGENT_DIR = dir;

		// The previous parent: its handlers on a live module are the baseline. Other modules (the parent's
		// message receiver, the needs-attention alerts) also handle agent_before_settle, so the count itself is not the contract.
		const previous = new ExtensionRecorder();
		const replacement = new ExtensionRecorder();
		const ctx = extensionContext();

		try {
			subagentsExtension(previous);
			const baseline = settleHandlers(previous);
			assert.ok(baseline > 0, "a fresh factory handles agent_before_settle");
			// The previous parent's module shuts down before the cached factory runs again.
			moduleAbortController.abort();

			subagentsExtension(replacement);
			assert.equal(settleHandlers(replacement), baseline, "the fresh factory must retain its cache lifecycle handlers");
		} finally {
			// Cache handlers run before the main shutdown handler by contract.
			for (const recorder of [previous, replacement]) {
				if (settleHandlers(recorder)) recorder.emitFirst({ type: "session_shutdown", reason: "new" }, ctx, 2);
			}
		}
	});
});
