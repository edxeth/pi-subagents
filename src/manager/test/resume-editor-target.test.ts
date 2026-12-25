import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, assert, describe, FixtureTui, it, usePrivateAgentDir } from "../../../test/support/index.ts";
import { extensionContext, recordingUi } from "../../../test/support/extension-context.ts";
import { overlayRuntime, renderText } from "../../../test/support/overlay-harness.ts";
import { rendererTheme } from "../../../test/support/theme.ts";
import { completedSubagentResults } from "../../child-run/state.ts";
import { SubagentsOverlay } from "../subagents-overlay.ts";

usePrivateAgentDir();

void describe("/subagents resume editor", () => {
	const dir = mkdtempSync(join(tmpdir(), "resume-editor-target-"));

	afterEach(() => {
		completedSubagentResults.clear();
		rmSync(dir, { recursive: true, force: true });
	});

	void it("sends the message, but no blank one, to the run it was opened for when a newer result moves the rows while the operator types", async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const parentSession = join(dir, "parent.jsonl");

		writeFileSync(
			parentSession,
			[
				{ type: "session", version: 3, id: "p", timestamp: "2026-01-01T00:00:00Z", cwd: dir },
				{
					type: "custom_message",
					id: "e1",
					parentId: null,
					timestamp: "2026-01-01T00:00:01Z",
					customType: "subagent_result",
					content: "",
					display: true,
					details: { id: "old", name: "older-scout", status: "completed", sessionFile: join(dir, "older.jsonl") },
				},
			]
				.map((entry) => `${JSON.stringify(entry)}\n`)
				.join(""),
		);

		const notices = new EventEmitter();
		const notified = once(notices, "notice");

		const ctx = extensionContext({
			cwd: dir,
			ui: recordingUi({ notify: (message) => notices.emit("notice", message) }),
			sessionManager: SessionManager.open(parentSession),
		});

		const overlay = new SubagentsOverlay(() => {}, ctx, rendererTheme(), overlayRuntime(), new FixtureTui(80, 24));

		try {
			overlay.handleInput("\u001b[C");
			await Promise.resolve();
			overlay.handleInput("m");
			overlay.handleInput("\r");
			assert.match(renderText(overlay), /Resume older-scout/, "a blank message is not sent");

			for (const key of "go on") overlay.handleInput(key);

			completedSubagentResults.set("new", {
				id: "new",
				name: "newer-scout",
				task: "",
				summary: "",
				exitCode: 0,
				elapsed: 1,
				mode: "background",
				status: "completed",
				deliveryState: "detached",
				parentClosePolicy: "terminate",
				async: true,
				deliveredTo: null,
				sessionFile: join(dir, "newer.jsonl"),
			});

			t.mock.timers.tick(1000);
			await Promise.resolve();

			assert.match(renderText(overlay), /Resume older-scout/);
			overlay.handleInput("\r");
			assert.deepEqual(await notified, [`Failed: Session file not found: ${join(dir, "older.jsonl")}`]);
		} finally {
			overlay.dispose();
		}
	});
});
