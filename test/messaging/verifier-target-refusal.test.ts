import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { runningSubagents } from "../../src/child-run/state.ts";
import { inboxPathForSession, listPendingLetters } from "../../src/messaging/inbox.ts";
import { getVerifierAttemptSidecarPath } from "../../src/session/verifier-attempt-marker.ts";
import { registerParentMessaging } from "../../src/messaging/tool/parent-messaging.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { afterEach, assert, createTestDir, describe, it } from "../support/index.ts";
import { toolContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";

function running(id: string, name: string, overrides: Partial<RunningSubagent> = {}) {
	const subagent: RunningSubagent = {
		id,
		name,
		agent: "worker",
		task: "t",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		startTime: 0,
		sessionFile: join(createTestDir(), `${id}.jsonl`),
		launchMetadata: { version: 1, mode: "background", messageFrom: "all" },
		...overrides,
	};

	return subagent;
}

function verifierRefusal(name: string, id: string) {
	return new RegExp(
		`^Error: Refused: ${name} \\(${id}\\) is part of an llm-as-a-verifier run; its attempts stay independent and take no messages\\.$`,
	);
}

async function sendFromTopLevel(to: string) {
	const recorder = new ExtensionRecorder();
	registerParentMessaging(recorder.api, () => true, {});
	const tool = recorder.tools.get("subagent_message");
	assert.ok(tool);
	const dir = createTestDir();
	const ctx = toolContext({ sessionManager: SessionManager.create(dir, dir), cwd: "/repo" });

	await tool.execute("call", { to, message: "Check the schema.", kind: "request" }, undefined, undefined, ctx);
}

afterEach(() => runningSubagents.clear());

void describe("a member of an llm-as-a-verifier run takes no messages (ADR 0006; ticket 12)", () => {
	void it("refuses a marked attempt and an adopted verifier run, by name and by run id, and writes nothing", async () => {
		const attempt = running("v1", "attempt-1");
		writeFileSync(getVerifierAttemptSidecarPath(attempt.sessionFile), "{}");
		const adopted = running("v2", "verify", { verifiedRunDir: "/runs/r1" });
		runningSubagents.set(attempt.id, attempt);
		runningSubagents.set(adopted.id, adopted);

		await Promise.all(
			(
				[
					[attempt, "attempt-1"],
					[attempt, "v1"],
					[adopted, "verify"],
					[adopted, "v2"],
				] as const
			).map(([child, to]) => assert.rejects(sendFromTopLevel(to), verifierRefusal(child.name, child.id), to)),
		);

		for (const child of [attempt, adopted]) {
			assert.deepEqual(listPendingLetters(inboxPathForSession(child.sessionFile)), []);
		}
	});
});
