import { writeFileSync } from "node:fs";
import * as fc from "fast-check";
import { readChildStateSidecar } from "../../src/child-state/child-state-sidecar.ts";
import { declaredCallLimitMs } from "../../src/child-state/declared-call-limit.ts";
import { readSubagentLaunchMetadata } from "../../src/session/launch-metadata-reader.ts";
import type { JsonValue } from "../../src/session/session-json.ts";
import { readTaskBudgetSidecar } from "../../src/observe/task-budget-sidecar.ts";
import { assert, createTestDir, describe, it, join } from "../support/index.ts";
import { childStateFixture } from "../support/observation-sessions.ts";

const MAX_TIMER_MS = 2_147_483_647;

const number = fc.oneof(
	fc.double(),
	fc.integer(),
	fc.constantFrom(0, -1, 1.5, MAX_TIMER_MS, MAX_TIMER_MS + 1, Number.MAX_SAFE_INTEGER + 2),
);

const notNumber = fc.oneof(
	fc.string(),
	fc.boolean(),
	fc.constant(null),
	fc.array(fc.integer()),
	fc.dictionary(fc.string(), fc.integer()),
);

const notString = fc.oneof(number, fc.boolean(), fc.constant(null), fc.array(fc.string()));

void describe("idle alert parsers and stored fields over any input (review F6)", () => {
	void it("reads bash's timeout only from a positive finite number of seconds", () => {
		fc.assert(
			fc.property(number, (timeout) => {
				const expected = Number.isFinite(timeout) && timeout > 0 ? Math.round(timeout * 1000) : undefined;
				assert.equal(declaredCallLimitMs("bash", { command: "make", timeout }), expected);
			}),
		);
		fc.assert(
			fc.property(notNumber, (timeout) =>
				assert.equal(declaredCallLimitMs("bash", { command: "make", timeout }), undefined),
			),
		);
	});

	void it("reads codemode's timeout_ms only from a first-line option holding a positive integer up to 2^31-1", () => {
		fc.assert(
			fc.property(number, fc.boolean(), (timeoutMs, firstLine) => {
				const options = `// @options: ${JSON.stringify({ timeout_ms: timeoutMs })}`;
				const code = firstLine ? `${options}\ntext(1);` : `text(1);\n${options}`;
				const valid = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= MAX_TIMER_MS;

				assert.equal(declaredCallLimitMs("codemode", { code }), firstLine && valid ? timeoutMs : undefined);
			}),
		);
		fc.assert(
			fc.property(notNumber, (timeoutMs) => {
				const code = `// @options: ${JSON.stringify({ timeout_ms: timeoutMs })}\ntext(1);`;
				assert.equal(declaredCallLimitMs("codemode", { code }), undefined);
			}),
		);
	});

	void it("reads no limit from a script without an options line, nor from other tools", () => {
		fc.assert(
			fc.property(
				fc.string(),
				fc.oneof(fc.string(), fc.constantFrom("read", "ask_user", "Bash", "codemode ")),
				number,
				(code, tool, timeout) => {
					if (!code.trimStart().startsWith("// @options:"))
						assert.equal(declaredCallLimitMs("codemode", { code }), undefined);

					if (tool !== "bash" && tool !== "codemode")
						assert.equal(declaredCallLimitMs(tool, { timeout, code }), undefined);
				},
			),
		);
	});

	void it("keeps a running call whatever its declaredLimitMs and argsHash hold, and only well-formed values", () => {
		const sessionFile = join(createTestDir(), "child.jsonl");

		const decode = (declaredLimitMs: JsonValue, argsHash: JsonValue) => {
			const call = { id: "c", name: "bash", args: "{}", startedAt: 1, declaredLimitMs, argsHash };
			writeFileSync(
				`${sessionFile}.state`,
				JSON.stringify({ version: 1, ...childStateFixture(), runningTools: [call] }),
			);
			const read = readChildStateSidecar(sessionFile);

			if (read.kind !== "ok") throw new Error(JSON.stringify(read));

			return read.state.runningTools[0];
		};

		fc.assert(
			fc.property(number, fc.string(), (limit, hash) => {
				const decoded = decode(limit, hash);
				assert.equal(decoded.declaredLimitMs, Number.isFinite(limit) && limit > 0 ? limit : undefined);
				assert.equal(decoded.argsHash, hash === "" ? undefined : hash);
			}),
		);
		fc.assert(
			fc.property(notNumber, notString, (limit, hash) => {
				const decoded = decode(limit, hash);
				assert.deepEqual([decoded.declaredLimitMs, decoded.argsHash, decoded.id], [undefined, undefined, "c"]);
			}),
		);
	});

	void it("reads the task's idle alert count only as a non-negative number, missing as 0", () => {
		const sessionFile = join(createTestDir(), "parent.jsonl");

		const read = (idleAlerts: JsonValue | undefined) => {
			writeFileSync(
				`${sessionFile}.task-budget`,
				JSON.stringify({ version: 1, taskId: "t", attentionAlerts: 1, idleAlerts }),
			);
			const result = readTaskBudgetSidecar(sessionFile);

			return result.kind === "ok" ? result.budget.idleAlerts : result.kind;
		};

		assert.equal(read(undefined), 0);
		fc.assert(
			fc.property(number, (count) =>
				assert.equal(read(count), Number.isFinite(count) && count >= 0 ? count + 0 : "unreadable"),
			),
		);
		fc.assert(
			fc.property(notNumber, (count) => assert.equal(read(count), count === null ? "unreadable" : "unreadable")),
		);
	});

	void it("keeps a stored idleAlert only as whole non-negative seconds, and never refuses the record for it", () => {
		const file = join(createTestDir(), "child.jsonl");

		const read = (idleAlert: JsonValue) => {
			const data = { version: 1, mode: "background", name: "child", denyTools: [], idleAlert };
			const entry = { type: "custom", customType: "pi-subagents_launch_metadata", id: "a", parentId: null, data };
			writeFileSync(file, `${JSON.stringify(entry)}\n`);

			return readSubagentLaunchMetadata(file);
		};

		fc.assert(
			fc.property(fc.oneof(number, notNumber), (idleAlert) => {
				const metadata = read(idleAlert);
				const valid = Number.isSafeInteger(idleAlert) && Number(idleAlert) >= 0;

				assert.equal(metadata?.idleAlert, valid ? Number(idleAlert) + 0 : undefined);
				assert.equal(metadata?.invalidPolicyFields, undefined);
			}),
		);
		assert.equal(read(-0)?.idleAlert, 0, "JSON writes -0 as 0");
	});
});
