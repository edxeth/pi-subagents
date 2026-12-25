import type { ToolExecutionStartEvent } from "@earendil-works/pi-coding-agent";
import { installChildStateRecorder } from "../child-state-recorder.ts";
import { RECORDED_SESSION_WORK } from "../../jobs/recorded-session-work.ts";
import { readChildStateSidecar } from "../child-state-sidecar.ts";
import { declaredCallLimitMs } from "../declared-call-limit.ts";
import { assert, createTestDir, describe, it, join, writeFileSync } from "../../../test/support/index.ts";
import { extensionContext } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";

function code(first: string) {
	return { code: `${first}\nawait tools.bash({ command: "make" });` };
}

void describe("the time limit a call declares (idle alert plan 3.3)", () => {
	void it("reads bash's timeout in seconds, Pi's unit for it", () => {
		assert.equal(declaredCallLimitMs("bash", { command: "make", timeout: 120 }), 120_000);
		assert.equal(declaredCallLimitMs("bash", { command: "make", timeout: 1.5 }), 1500);
		assert.equal(declaredCallLimitMs("bash", { command: "make", timeout: 120_000 }), 120_000_000);
	});

	void it("reads no limit from a bash call without a usable timeout", () => {
		for (const timeout of [0, -5, "30", null, true]) {
			assert.equal(declaredCallLimitMs("bash", { command: "make", timeout }), undefined, JSON.stringify(timeout));
		}

		assert.equal(declaredCallLimitMs("bash", { command: "make" }), undefined);
	});

	void it("reads timeout_ms from a codemode script's first-line options, as Pi parses them", () => {
		assert.equal(declaredCallLimitMs("codemode", code('// @options: {"timeout_ms": 60000}')), 60_000);
		assert.equal(
			declaredCallLimitMs("codemode", code('  // @options: {"max_output_tokens": 10, "timeout_ms": 5}\r')),
			5,
		);

		for (const first of [
			"// @options: {}",
			'// @options: {"timeout_ms": 0}',
			'// @options: {"timeout_ms": 1.5}',
			'// @options: {"timeout_ms": 2147483648}',
			'// @options: {"timeout_ms": "60000"}',
			"// @options: {timeout_ms: 60000}",
			"const a = 1;",
		]) {
			assert.equal(declaredCallLimitMs("codemode", code(first)), undefined, first);
		}

		assert.equal(
			declaredCallLimitMs("codemode", { code: 'text(1);\n// @options: {"timeout_ms": 60000}' }),
			undefined,
			"only the first line holds options",
		);
	});

	void it("reads no limit for other tools, whatever their arguments", () => {
		assert.equal(declaredCallLimitMs("read", { path: "a.ts", timeout: 30 }), undefined);
		assert.equal(declaredCallLimitMs("mcp", { timeout_ms: 30 }), undefined);
	});

	void it("keeps the declared limit of a bash command longer than the 2 KB the state file keeps of its arguments", (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_800_000_000_000 });
		const sessionFile = join(createTestDir(), "child.jsonl");
		writeFileSync(sessionFile, "");
		const recorder = new ExtensionRecorder();
		installChildStateRecorder(recorder.api, RECORDED_SESSION_WORK, { PI_SUBAGENT_SESSION: sessionFile });
		const ctx = extensionContext();
		recorder.emit({ type: "session_start", reason: "startup" }, ctx);
		recorder.emit({ type: "agent_start" }, ctx);

		const start: ToolExecutionStartEvent = {
			type: "tool_execution_start",
			toolCallId: "call-1",
			toolName: "bash",
			args: { command: `cat <<'EOF'\n${"x".repeat(3000)}\nEOF`, timeout: 900 },
		};

		recorder.emit(start, ctx);
		t.mock.timers.tick(600);
		const read = readChildStateSidecar(sessionFile);

		if (read.kind !== "ok") throw new Error(JSON.stringify(read));
		const [call] = read.state.runningTools;
		assert.ok(call.args.endsWith("…"), "the recorded arguments are cut, the timeout with them");
		assert.equal(call.declaredLimitMs, 900_000);
	});
});
