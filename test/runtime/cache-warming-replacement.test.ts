import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { moduleAbortController } from "../../src/runtime/state.ts";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	it,
	join,
	mkdirSync,
	resetSubagentStateForTest,
	subagentsExtension,
	writeFileSync,
} from "../support/index.ts";

describe("cache warming across cached extension factories", () => {
	afterEach(() => resetSubagentStateForTest());
	it("a previous parent's module shutdown does not disable the replacement parent's warmer", () => {
		const dir = createTestDir();
		mkdirSync(join(dir, "agents"), { recursive: true });
		writeFileSync(
			join(dir, "agents", "worker.md"),
			"---\nname: worker\ndescription: Offline fixture\n---\nWorker.",
		);
		process.env.PI_CODING_AGENT_DIR = dir;
		moduleAbortController.abort();
		const handlers = new Map<string, Set<(event: unknown) => unknown>>();
		// SAFETY: This test crosses only registration and cache shutdown. The main
		// runtime shutdown handler, which needs a context, is not invoked here.
		const pi = {
			on(name: string, handler: (event: unknown) => unknown) {
				let set = handlers.get(name);
				if (!set) {
					set = new Set();
					handlers.set(name, set);
				}
				set.add(handler);
				return () => {
					set.delete(handler);
				};
			},
			getSettings: () => ({ cacheWarming: "streaming" }),
			registerEntryRenderer() {},
			registerMessageRenderer() {},
			registerTool() {},
			registerCommand() {},
			registerShortcut() {},
		} as unknown as ExtensionAPI;
		try {
			subagentsExtension(pi);
			assert.equal(
				handlers.get("agent_before_settle")?.size,
				1,
				"the fresh factory must retain its cache lifecycle handlers",
			);
		} finally {
			// Cache handlers run before the main shutdown handler by contract.
			if (handlers.get("agent_before_settle")?.size) {
				for (const handler of [
					...(handlers.get("session_shutdown") ?? []),
				].slice(0, 2)) {
					handler({ type: "session_shutdown", reason: "new" });
				}
			}
		}
	});
});
