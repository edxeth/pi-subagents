import { join } from "node:path";
import { describe, it } from "node:test";
import { readAnswerWaitSidecar } from "../../src/session/answer-wait-sidecar.ts";
import { createAnswerWaitDeclaration } from "../../src/tools/answer-wait-declaration.ts";
import { PI_SUBAGENT_IDLE_TIMEOUT, PI_SUBAGENT_TIMEOUT_STARTED_AT } from "../../src/tools/timeout-reminders.ts";
import { afterEach, assert, createTestDir } from "../support/index.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { subagentDoneExtension } from "../support/project.ts";

const RUN_STARTED_AT = 1_700_000_000_000;

function childEnv(overrides: Record<string, string | undefined> = {}) {
	const sessionFile = join(createTestDir(), "child.jsonl");

	const env: NodeJS.ProcessEnv = {
		PI_SUBAGENT_SESSION: sessionFile,
		[PI_SUBAGENT_IDLE_TIMEOUT]: "180",
		[PI_SUBAGENT_TIMEOUT_STARTED_AT]: String(RUN_STARTED_AT),
		...overrides,
	};

	for (const [key, value] of Object.entries(overrides)) if (value === undefined) delete env[key];

	return { env, sessionFile };
}

void describe("the child's declared wait for its parent's answer", () => {
	void it("declares the wait with its deadline and run, and withdraws it when the wait ends", () => {
		const { env, sessionFile } = childEnv();
		const declaration = createAnswerWaitDeclaration(env);

		declaration.begin("m-1a2b3c4d", RUN_STARTED_AT + 600_000);
		assert.deepEqual(readAnswerWaitSidecar(sessionFile), {
			questionId: "m-1a2b3c4d",
			deadlineAt: RUN_STARTED_AT + 600_000,
			runStartedAt: RUN_STARTED_AT,
		});

		declaration.end();
		assert.equal(readAnswerWaitSidecar(sessionFile), undefined);
	});

	void it("declares nothing for a child without an idle budget: its parent reads no clock", () => {
		const { env, sessionFile } = childEnv({ [PI_SUBAGENT_IDLE_TIMEOUT]: undefined });
		const declaration = createAnswerWaitDeclaration(env);

		declaration.begin("m-1a2b3c4d", RUN_STARTED_AT + 600_000);
		assert.equal(readAnswerWaitSidecar(sessionFile), undefined);
		assert.doesNotThrow(() => declaration.end());
	});

	void it("declares nothing without a session file to declare beside", () => {
		const { env, sessionFile } = childEnv({ PI_SUBAGENT_SESSION: undefined });

		createAnswerWaitDeclaration(env).begin("m-1a2b3c4d", RUN_STARTED_AT + 600_000);
		assert.equal(readAnswerWaitSidecar(sessionFile), undefined);
	});

	void it("refuses only a wait in a broken environment: an idle budget without the run's start instant", () => {
		for (const startedAt of [undefined, "", "soon", "-5"]) {
			const { env, sessionFile } = childEnv({ [PI_SUBAGENT_TIMEOUT_STARTED_AT]: startedAt });
			const declaration = createAnswerWaitDeclaration(env);

			assert.throws(() => declaration.begin("m-1a2b3c4d", RUN_STARTED_AT + 600_000), /PI_SUBAGENT_TIMEOUT_STARTED_AT/);
			assert.equal(readAnswerWaitSidecar(sessionFile), undefined);
			assert.doesNotThrow(() => declaration.end());
		}
	});

	// A verifier attempt (src/vf/run/launch.ts) gets the idle budget without the run's start instant and never
	// waits; a throw at load would drop the whole child extension, with its exit record and subagent_done.
	void describe("the child extension loads without the run's start instant", () => {
		const savedEnv = new Map(
			["PI_SUBAGENT_SESSION", PI_SUBAGENT_IDLE_TIMEOUT, PI_SUBAGENT_TIMEOUT_STARTED_AT].map((name) => [
				name,
				process.env[name],
			]),
		);

		afterEach(() => {
			for (const [name, value] of savedEnv) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		});

		void it("loads for a child with an idle budget and no run start, like a verifier attempt", () => {
			process.env.PI_SUBAGENT_SESSION = childEnv().sessionFile;
			process.env[PI_SUBAGENT_IDLE_TIMEOUT] = "180";
			delete process.env[PI_SUBAGENT_TIMEOUT_STARTED_AT];
			const recorder = new ExtensionRecorder();

			assert.doesNotThrow(() => subagentDoneExtension(recorder.api));
			assert.ok(recorder.tools.has("subagent_done"), "the child extension registered its tools");
		});
	});
});
