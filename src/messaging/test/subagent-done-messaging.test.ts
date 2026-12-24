import { existsSync } from "node:fs";
import { join } from "node:path";
import { inboxPathForSession } from "../inbox.ts";
import { assert, createTestDir, describe, it } from "../../../test/support/index.ts";
import { extensionContext } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";
import { subagentDoneExtension } from "../../../test/support/project.ts";
import { sessionShutdownEvent, sessionStartEvent } from "../../../test/support/extension-events.ts";

const KEYS = ["PI_SUBAGENT_SESSION", "PI_SUBAGENT_DISABLE_MESSAGING"] as const;

function childHasInbox(env: Partial<Record<(typeof KEYS)[number], string>>) {
	const saved = KEYS.map((key) => [key, process.env[key]] as const);
	const sessionFile = join(createTestDir(), "child.jsonl");
	process.env.PI_SUBAGENT_SESSION = sessionFile;

	for (const key of KEYS.slice(1)) {
		if (env[key] === undefined) delete process.env[key];
		else process.env[key] = env[key];
	}

	const recorder = new ExtensionRecorder();
	const ctx = extensionContext({ mode: "print", hasUI: false });

	try {
		subagentDoneExtension(recorder.api);
		recorder.emit(sessionStartEvent(), ctx);

		return existsSync(inboxPathForSession(sessionFile));
	} finally {
		recorder.emit(sessionShutdownEvent(), ctx);

		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

void describe("child extension installs the message receiver", () => {
	void it("gives every subagent child an inbox beside its session file", () => {
		assert.equal(childHasInbox({}), true);
	});

	void it("installs no receiver and no inbox with PI_SUBAGENT_DISABLE_MESSAGING=1", () => {
		assert.equal(childHasInbox({ PI_SUBAGENT_DISABLE_MESSAGING: "1" }), false);
	});
});
