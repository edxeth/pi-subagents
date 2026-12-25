import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	clearSubagentExitSidecar,
	consumeSubagentExitSignal,
	getSubagentExitSidecarPath,
	type SubagentExitRecord,
	writeSubagentExitSidecar,
} from "../exit-sidecar.ts";
import type { JsonObject } from "../session-json.ts";
import { assert, createTestDir } from "../../../test/support/index.ts";

void describe("subagent exit sidecars", () => {
	void it("stores exit sidecars next to the child session and consumes them once", () => {
		const dir = createTestDir();
		const sessionFile = join(dir, "child.jsonl");
		const exitFile = getSubagentExitSidecarPath(sessionFile);
		writeFileSync(sessionFile, "");
		writeFileSync(exitFile, JSON.stringify({ type: "done", outputTokens: 7 }));

		assert.equal(exitFile, `${sessionFile}.exit`);
		assert.deepEqual(consumeSubagentExitSignal(sessionFile), {
			reason: "done",
			exitCode: 0,
			outputTokens: 7,
		});
		assert.equal(existsSync(exitFile), false);
		assert.equal(consumeSubagentExitSignal(sessionFile), null);
	});

	void it("supersedes only existing error signals when requested", () => {
		const dir = createTestDir();
		const sessionFile = join(dir, "child.jsonl");
		const exitFile = getSubagentExitSidecarPath(sessionFile);

		for (const replacement of [
			{ type: "done", outputTokens: 8 },
			{ type: "ping", name: "child", message: "help" },
		] satisfies SubagentExitRecord[]) {
			writeFileSync(exitFile, JSON.stringify({ type: "error", errorMessage: "transient" }));
			writeSubagentExitSidecar(sessionFile, replacement, { supersede: true });
			assert.deepEqual(JSON.parse(readFileSync(exitFile, "utf8")), replacement);
		}
	});

	void it("never supersedes existing done or ping signals", () => {
		const dir = createTestDir();
		const sessionFile = join(dir, "child.jsonl");
		const exitFile = getSubagentExitSidecarPath(sessionFile);

		for (const existing of [{ type: "done" }, { type: "ping", message: "help" }]) {
			writeFileSync(exitFile, JSON.stringify(existing));
			writeSubagentExitSidecar(sessionFile, { type: "done", outputTokens: 8 }, { supersede: true });
			assert.deepEqual(JSON.parse(readFileSync(exitFile, "utf8")), existing);
		}
	});

	void it("replaces an unreadable sidecar with a genuine completion", () => {
		const dir = createTestDir();
		const sessionFile = join(dir, "child.jsonl");
		const exitFile = getSubagentExitSidecarPath(sessionFile);
		const completion: SubagentExitRecord = { type: "done", outputTokens: 8 };
		writeFileSync(exitFile, "{truncated");

		writeSubagentExitSidecar(sessionFile, completion, { supersede: true });

		assert.deepEqual(JSON.parse(readFileSync(exitFile, "utf8")), completion);
	});

	void it("keeps first-write-wins behavior by default", () => {
		const dir = createTestDir();
		const sessionFile = join(dir, "child.jsonl");
		const exitFile = getSubagentExitSidecarPath(sessionFile);
		const error = { type: "error", errorMessage: "failure" };
		writeFileSync(exitFile, JSON.stringify(error));

		writeSubagentExitSidecar(sessionFile, { type: "done" });

		assert.deepEqual(JSON.parse(readFileSync(exitFile, "utf8")), error);
	});

	void it("clears stale sidecars before reusing a session path", () => {
		const dir = createTestDir();
		const sessionFile = join(dir, "resumed-child.jsonl");
		const exitFile = getSubagentExitSidecarPath(sessionFile);
		writeFileSync(sessionFile, "");
		writeFileSync(exitFile, JSON.stringify({ type: "done", outputTokens: 99 }));

		clearSubagentExitSidecar(sessionFile);

		assert.equal(existsSync(exitFile), false);
		assert.equal(consumeSubagentExitSignal(sessionFile), null);
	});
});

function consume(text: string) {
	const dir = createTestDir();

	try {
		const sessionFile = join(dir, "child.jsonl");
		const exitFile = `${sessionFile}.exit`;
		writeFileSync(exitFile, text);

		return { result: consumeSubagentExitSignal(sessionFile), consumed: !existsSync(exitFile) };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function decode(payload: JsonObject) {
	const { result, consumed } = consume(JSON.stringify(payload));
	assert.equal(consumed, true);
	assert.ok(result, "expected a decoded exit signal");

	return result;
}

const ROOT_IGNORES_FOLDER_MODES = process.getuid?.() === 0 && "root ignores folder permissions";

void describe("consumeSubagentExitSignal cleanup", () => {
	void it(
		"returns a readable verdict and throws nothing when removing the record fails",
		{ skip: ROOT_IGNORES_FOLDER_MODES },
		(t) => {
			const dir = createTestDir();
			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(`${sessionFile}.exit`, JSON.stringify({ type: "error", errorMessage: "recorded error" }));
			const reported = t.mock.method(console, "error");
			chmodSync(dir, 0o500);

			try {
				assert.deepEqual(consumeSubagentExitSignal(sessionFile), {
					reason: "error",
					exitCode: 1,
					errorMessage: "recorded error",
				});
				assert.equal(reported.mock.callCount(), 1, "the failed removal is reported");
			} finally {
				chmodSync(dir, 0o700);
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);
});

void describe("consumeSubagentExitSignal decoding", () => {
	void it("carries the context-pressure completion reason to the parent", () => {
		assert.deepEqual(decode({ type: "done", completionReason: "context-pressure" }), {
			reason: "done",
			exitCode: 0,
			completionReason: "context-pressure",
		});
	});

	void it("does not invent a completion reason", () => {
		const decoded = decode({ type: "done", outputTokens: 4 });
		assert.equal("completionReason" in decoded, false);
		assert.equal(decode({ type: "done", completionReason: "bogus" }).completionReason, undefined);
	});

	void it("decodes ping payloads", () => {
		assert.deepEqual(
			decode({
				type: "ping",
				name: "Worker",
				message: "need help",
			}),
			{
				reason: "ping",
				exitCode: 0,
				ping: { name: "Worker", message: "need help" },
			},
		);
	});

	void it("decodes error payloads with non-zero exit code, errorMessage and output tokens", () => {
		assert.deepEqual(
			decode({
				type: "error",
				errorMessage: "Anthropic 529 Overloaded after 3 retries",
				stopReason: "error",
				outputTokens: 17,
			}),
			{
				reason: "error",
				exitCode: 1,
				errorMessage: "Anthropic 529 Overloaded after 3 retries",
				outputTokens: 17,
			},
		);
	});

	void it("treats unknown payload shapes as done", () => {
		assert.deepEqual(decode({}), { reason: "done", exitCode: 0 });
	});

	void it("falls back to defaults for ping fields that are not strings", () => {
		assert.deepEqual(decode({ type: "ping", name: 7, message: { text: "x" } }).ping, {
			name: "subagent",
			message: "",
		});
		assert.deepEqual(decode({ type: "ping", name: "", message: "" }).ping, { name: "", message: "" });
	});

	void it("stays a failure with a message of its own when the error message is missing, blank or not a string", () => {
		for (const payload of [{}, { errorMessage: "   " }, { errorMessage: 5 }, { errorMessage: null }]) {
			const { reason, exitCode, errorMessage } = decode({ type: "error", ...payload });

			assert.deepEqual([reason, exitCode], ["error", 1]);
			assert.match(errorMessage ?? "", /no errorMessage/);
		}
	});

	void it("ignores token counts that are not numbers", () => {
		assert.deepEqual(decode({ type: "done", outputTokens: "9", contextTokens: 5, contextWindow: "10" }), {
			reason: "done",
			exitCode: 0,
		});
	});

	void it("threads final context usage through done payloads", () => {
		assert.deepEqual(
			decode({
				type: "done",
				contextTokens: 145_000,
				contextWindow: 200_000,
			}),
			{
				reason: "done",
				exitCode: 0,
				contextTokens: 145_000,
				contextWindow: 200_000,
			},
		);
	});
});

void describe("consumeSubagentExitSignal payload shapes", () => {
	void it("reads an array payload as a done signal and consumes it", () => {
		assert.deepEqual(consume('[{"type":"error"}]'), { result: { reason: "done", exitCode: 0 }, consumed: true });
	});

	void it("leaves scalar, null and unparsable payloads unconsumed", () => {
		for (const text of ["null", "0", '"done"', "true", "{"]) {
			assert.deepEqual(consume(text), { result: null, consumed: false }, text);
		}
	});
});
