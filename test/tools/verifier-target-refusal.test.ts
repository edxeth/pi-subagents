import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { runningSubagents } from "../../src/runtime/state.ts";
import { inboxPathForSession, listPendingLetters } from "../../src/session/inbox.ts";
import { getVerifierAttemptSidecarPath } from "../../src/session/verifier-attempt-marker.ts";
import { registerParentMessaging } from "../../src/tools/parent-messaging.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { afterEach, assert, createTestDir, describe, it } from "../support/index.ts";
import { toolContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";

/**
 * The sender's tool refuses a member of an llm-as-a-verifier run, under its
 * name and its run id (ADR 0006, "Delivery by receiver state": attempts stay
 * independent and take no messages). Two markers make a child part of such a
 * run: an attempt's session sidecar, and the run directory of the run that
 * adopted the attempts.
 */

function running(id: string, name: string, overrides: Partial<RunningSubagent> = {}): RunningSubagent {
	return {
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
}

function verifierRefusal(name: string, id: string): RegExp {
	return new RegExp(
		`^Error: Refused: ${name} \\(${id}\\) is part of an llm-as-a-verifier run; its attempts stay independent and take no messages\\.$`,
	);
}

async function sendFromTopLevel(to: string): Promise<void> {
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

		// Refusals write nothing, so the sends cannot affect each other.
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
