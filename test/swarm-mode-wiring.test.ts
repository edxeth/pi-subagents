import { SessionManager } from "@earendil-works/pi-coding-agent";
import subagentsExtension, { setRunningSubagentForTest } from "../src/subagents.ts";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	it,
	join,
	writeFileSync,
	usePrivateAgentDir,
} from "./support/index.ts";
import { extensionContext } from "./support/extension-context.ts";
import { resetSubagentStateForTest } from "./support/project.ts";
import { SubagentsExtensionHost } from "./support/subagents-extension-host.ts";

usePrivateAgentDir({ withAgent: true });

void describe("swarm mode wiring", () => {
	afterEach(() => resetSubagentStateForTest());

	void it("turns a finished swarm off while only another session's adopted verifier run is running", async () => {
		const dir = createTestDir();
		const host = new SubagentsExtensionHost();
		const sessionManager = SessionManager.inMemory(dir);
		const boardFile = join(dir, "board.md");
		writeFileSync(boardFile, "| # | Task | State |\n|---|------|-------|\n| 1 | piece | done |\n");

		sessionManager.appendCustomEntry("pi-subagents:swarm", {
			version: 1,
			active: true,
			sessionId: sessionManager.getSessionId(),
			boardFile,
			resultsFolder: join(dir, "results"),
		});

		const ctx = extensionContext({ cwd: dir, hasUI: false, sessionManager });
		subagentsExtension(host.api);
		await host.emitAndCollect({ type: "session_start", reason: "startup" }, ctx);

		setRunningSubagentForTest({
			id: "foreign",
			name: "foreign",
			task: "verify",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "continue",
			startTime: Date.now(),
			sessionFile: "",
			autoExit: true,
			verifiedRunDir: join(dir, "vf-run"),
			verifiedRunCancelDenied: true,
		});

		await host.emitAndCollect({ type: "agent_settled", aborted: false }, ctx);

		assert.deepEqual(
			host.appendedEntries.filter((entry) => entry.customType === "pi-subagents:swarm").map((entry) => entry.data),
			[{ version: 1, active: false }],
		);
		await host.shutdownSession(ctx);
	});
});
