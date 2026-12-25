import {
	assert,
	after,
	before,
	createTestDir,
	describe,
	it,
	join,
	rmSync,
	writeFileSync,
} from "../../../test/support/index.ts";
import { flattenSessionTrace, TRACE_BLOCK_LIMIT, TRACE_TOTAL_BUDGET } from "../flatten.ts";
import type { JsonObject } from "../../session/session-json.ts";

type Entry = JsonObject;

interface SessionFixture {
	dir: string;
	file: string;
}

function entry(id: string, parentId: string | null, extra: Entry) {
	return { id, parentId, timestamp: `2026-08-22T00:00:${id.length}00Z`, ...extra };
}

function userEntry(id: string, parentId: string | null, text: string) {
	return entry(id, parentId, {
		type: "message",
		message: { role: "user", content: [{ type: "text", text }] },
	});
}

function textEntry(id: string, parentId: string | null, text: string, thinking?: string) {
	const content: Entry[] = [];

	if (thinking) content.push({ type: "thinking", thinking });
	content.push({ type: "text", text });

	return entry(id, parentId, { type: "message", message: { role: "assistant", content } });
}

function toolCallEntry(id: string, parentId: string | null, name: string, args: Entry) {
	return entry(id, parentId, {
		type: "message",
		message: { role: "assistant", content: [{ type: "toolCall", id: `tc-${id}`, name, arguments: args }] },
	});
}

function toolResultEntry(id: string, parentId: string | null, callId: string, name: string, content: Entry[]) {
	return entry(id, parentId, {
		type: "message",
		message: { role: "toolResult", toolCallId: callId, toolName: name, content },
	});
}

function writeSession(dir: string, name: string, entries: Entry[]) {
	const file = join(dir, name);
	writeFileSync(file, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);

	return { dir, file } satisfies SessionFixture;
}

void describe("flattenSessionTrace", () => {
	let dir: string;

	before(() => {
		dir = createTestDir();
	});

	after(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	void it("walks the active leaf path and excludes abandoned branches", () => {
		const fixture = writeSession(dir, "branched.jsonl", [
			userEntry("user-1", null, "Fix the failing test"),
			textEntry("asst-1", "user-1", "I will inspect the test file."),
			userEntry("user-2a", "asst-1", "abandoned prompt about docs"),
			textEntry("asst-2a", "user-2a", "abandoned answer about docs"),
			userEntry("user-2b", "asst-1", "retry after the bad branch"),
			textEntry("asst-2b", "user-2b", "Final answer: the test needed a fixture reset."),
		]);

		const trace = flattenSessionTrace(fixture.file);
		assert.match(trace, /retry after the bad branch/);
		assert.match(trace, /Final answer: the test needed a fixture reset\./);
		assert.doesNotMatch(trace, /abandoned/);
	});

	void it("maps bash calls to [Command] and tool results to [Output]", () => {
		const fixture = writeSession(dir, "bash.jsonl", [
			userEntry("user-1", null, "Find the foo references"),
			toolCallEntry("asst-1", "user-1", "bash", { command: "rg foo src/ \n" }),
			toolResultEntry("tool-1", "asst-1", "tc-asst-1", "bash", [{ type: "text", text: "src/a.ts:1:foo" }]),
			textEntry("asst-2", "tool-1", "Done, one reference."),
		]);

		const trace = flattenSessionTrace(fixture.file);
		assert.match(trace, /\[Command\] rg foo src\//);
		assert.match(trace, /\[Output\]\nsrc\/a\.ts:1:foo/);
		assert.match(trace, /Done, one reference\./);
	});

	void it("maps script cells to the tool name plus the script, and cmd-shaped shells to the command", () => {
		const fixture = writeSession(dir, "scripts.jsonl", [
			userEntry("user-1", null, "Check both files"),
			toolCallEntry("asst-1", "user-1", "codemode", {
				code: 'const [a, b] = await Promise.all([tools.read({ path: "a.ts" }), tools.read({ path: "b.ts" })]);\ntext(a + b);',
			}),
			toolResultEntry("tool-1", "asst-1", "tc-asst-1", "codemode", [{ type: "text", text: "Script completed" }]),
			toolCallEntry("asst-2", "tool-1", "exec", { code: 'text(await tools.exec_command({ cmd: "ls" }));' }),
			toolResultEntry("tool-2", "asst-2", "tc-asst-2", "exec", [{ type: "text", text: "a.ts b.ts" }]),
			toolCallEntry("asst-3", "tool-2", "exec_command", { cmd: "git status --short" }),
		]);

		const trace = flattenSessionTrace(fixture.file);
		assert.match(trace, /\[Command\] codemode\nconst \[a, b\] = await Promise\.all/);
		assert.match(trace, /\[Command\] exec\ntext\(await tools\.exec_command/);
		assert.match(trace, /\[Command\] git status --short/);
	});

	void it("maps edit calls to a [Command] header plus diff-shaped old/new evidence", () => {
		const fixture = writeSession(dir, "edit.jsonl", [
			userEntry("user-1", null, "Rename alpha to beta"),
			toolCallEntry("asst-1", "user-1", "edit", {
				path: "src/a.ts",
				edits: [{ oldText: "const alpha = 1;", newText: "const beta = 2;" }],
			}),
			toolResultEntry("tool-1", "asst-1", "tc-asst-1", "edit", [{ type: "text", text: "Edited src/a.ts" }]),
		]);

		const trace = flattenSessionTrace(fixture.file);
		assert.match(trace, /\[Command\] edit src\/a\.ts/);
		assert.match(trace, /- const alpha = 1;/);
		assert.match(trace, /\+ const beta = 2;/);
	});

	void it("maps write calls to a [Command] header plus the new content", () => {
		const fixture = writeSession(dir, "write.jsonl", [
			userEntry("user-1", null, "Write the notes file"),
			toolCallEntry("asst-1", "user-1", "write", { path: "notes.md", content: "finding one\nfinding two" }),
			toolResultEntry("tool-1", "asst-1", "tc-asst-1", "write", [{ type: "text", text: "Wrote notes.md" }]),
		]);

		const trace = flattenSessionTrace(fixture.file);
		assert.match(trace, /\[Command\] write notes\.md/);
		assert.match(trace, /\+ finding one/);
		assert.match(trace, /\+ finding two/);
	});

	void it("marks image content with an omission marker instead of dropping it silently", () => {
		const fixture = writeSession(dir, "image.jsonl", [
			userEntry("user-1", null, "Check the screenshot"),
			toolResultEntry("tool-1", "user-1", "tc-x", "read", [{ type: "image", mimeType: "image/png", data: "aGk=" }]),
		]);

		const trace = flattenSessionTrace(fixture.file);
		assert.match(trace, /\[Image omitted: image\/png\]/);
	});

	void it("drops thinking blocks and bookkeeping entries, keeps visible assistant text", () => {
		const fixture = writeSession(dir, "drop.jsonl", [
			entry("sess", null, { type: "session", version: 3 }),
			entry("mc", "sess", { type: "model_change", provider: "anthropic", modelId: "opus" }),
			userEntry("user-1", "mc", "Do the work"),
			textEntry("asst-1", "user-1", "Visible plan", "secret deliberation should not leak"),
			entry("comp", "asst-1", {
				type: "compaction",
				summary: "compacted history",
				firstKeptEntryId: "user-1",
				tokensBefore: 10,
			}),
			entry("bs", "comp", { type: "branch_summary", fromId: "asst-1", summary: "summary of abandoned branch" }),
			entry("custom", "bs", { type: "custom", customType: "pi-subagents_launch_metadata", data: { name: "worker" } }),
			textEntry("asst-2", "custom", "Visible conclusion"),
		]);

		const trace = flattenSessionTrace(fixture.file);
		assert.match(trace, /Visible plan/);
		assert.match(trace, /Visible conclusion/);
		assert.doesNotMatch(trace, /secret deliberation/);
		assert.doesNotMatch(trace, /compacted history/);
		assert.doesNotMatch(trace, /summary of abandoned branch/);
		assert.doesNotMatch(trace, /pi-subagents_launch_metadata/);
	});

	void it("handles v3 custom_message and bashExecution entries", () => {
		const fixture = writeSession(dir, "v3.jsonl", [
			userEntry("user-1", null, "Run the checks"),
			entry("cm-1", "user-1", {
				type: "custom_message",
				customType: "subagent_boundary",
				content: "You are the worker agent. Task: run checks.",
				display: false,
			}),
			entry("bash-1", "cm-1", {
				type: "message",
				message: {
					role: "bashExecution",
					command: "npm test",
					output: "all tests passed",
					exitCode: 0,
					cancelled: false,
					truncated: false,
					timestamp: 1771620579506,
				},
			}),
			textEntry("asst-1", "bash-1", "Checks green."),
		]);

		const trace = flattenSessionTrace(fixture.file);
		assert.match(trace, /You are the worker agent\. Task: run checks\./);
		assert.match(trace, /\[Command\] npm test/);
		assert.match(trace, /\[Output\]\nall tests passed/);
		assert.match(trace, /Checks green\./);
	});

	void it("head+tail samples each output block at the block limit", () => {
		const big = `${"h".repeat(5000)}MIDDLE${"t".repeat(5000)}`;

		const fixture = writeSession(dir, "big.jsonl", [
			userEntry("user-1", null, "Dump a huge output"),
			toolResultEntry("tool-1", "user-1", "tc-x", "bash", [{ type: "text", text: big }]),
		]);

		const trace = flattenSessionTrace(fixture.file);
		const block = trace.slice(trace.indexOf("[Output]"));
		assert.ok(block.length <= TRACE_BLOCK_LIMIT, "capped block fits the limit");
		assert.match(
			block,
			new RegExp(`block truncated: ${big.length + "[Output]\n".length} chars reduced to head\\+tail`),
		);
		assert.match(trace, /h{50}/);
		assert.match(trace, /t{50}/);
		assert.doesNotMatch(trace, /MIDDLE/);
	});

	void it("enforces the total-trace budget deterministically and names the applied cap", () => {
		const entries = [userEntry("user-1", null, "Long task")];
		let parent = "user-1";

		for (let i = 0; i < 8; i++) {
			const call = toolCallEntry(`asst-${i}`, parent, "bash", { command: `echo step-${i}` });
			entries.push(call);

			const result = toolResultEntry(`tool-${i}`, `asst-${i}`, `tc-asst-${i}`, "bash", [
				{ type: "text", text: `output-${i}-${"x".repeat(3500)}` },
			]);

			entries.push(result);
			parent = `tool-${i}`;
		}

		const fixture = writeSession(dir, "budget.jsonl", entries);
		const trace = flattenSessionTrace(fixture.file);
		assert.ok(trace.length <= TRACE_TOTAL_BUDGET, `trace fits budget (got ${trace.length})`);
		assert.match(
			trace,
			new RegExp(`trace truncated: \\d+ chars omitted; total budget ${TRACE_TOTAL_BUDGET} chars applied`),
		);
		assert.equal(flattenSessionTrace(fixture.file), trace, "reduction is deterministic");
	});

	void it("returns the empty sentinel for a session with no traceable entries", () => {
		const fixture = writeSession(dir, "empty.jsonl", [
			entry("sess", null, { type: "session", version: 3 }),
			entry("mc", "sess", { type: "model_change", provider: "zai", modelId: "glm" }),
		]);

		const trace = flattenSessionTrace(fixture.file);
		assert.equal(trace, "(no trajectory data)");
	});

	void it("skips content elements that are not blocks instead of failing the whole trace", () => {
		const fixture = writeSession(dir, "junk-blocks.jsonl", [
			entry("user-1", null, {
				type: "message",
				message: { role: "user", content: [null, 7, "stray", { type: "text", text: "real prompt" }] },
			}),
			entry("asst-1", "user-1", {
				type: "message",
				message: { role: "assistant", content: [null, { type: "toolCall", name: "bash", arguments: [1, 2] }] },
			}),
			entry("tool-1", "asst-1", {
				type: "message",
				message: { role: "toolResult", content: [null, { type: "text", text: "ok output" }, { type: "image" }] },
			}),
		]);

		const trace = flattenSessionTrace(fixture.file);
		assert.match(trace, /\[User\] real prompt/);
		assert.match(trace, /^\[Command\] bash \{\}$/m);
		assert.match(trace, /\[Output\]\nok output/);
		assert.match(trace, /\[Image omitted: unknown\]/);
	});

	void it("stops at an orphaned parentId instead of throwing", () => {
		const fixture = writeSession(dir, "orphan.jsonl", [
			userEntry("user-1", null, "root"),
			textEntry("orphan", "missing-parent", "orphaned leaf"),
		]);

		assert.equal(flattenSessionTrace(fixture.file), "orphaned leaf");
	});

	void it("renders the branch in file order, root to leaf", () => {
		const fixture = writeSession(dir, "order.jsonl", [
			userEntry("user-1", null, "one"),
			textEntry("asst-1", "user-1", "two"),
			toolResultEntry("tool-1", "asst-1", "tc", "bash", [{ type: "text", text: "three" }]),
		]);

		assert.equal(flattenSessionTrace(fixture.file), "[User] one\ntwo\n[Output]\nthree");
	});
});

void describe("flatten trace assistant rendering", () => {
	let dir = "";

	before(() => {
		dir = createTestDir();
	});

	after(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	void it("renders a patch tool call as one [Command] block carrying its input", () => {
		const fixture = writeSession(dir, "patch.jsonl", [
			userEntry("user-1", null, "Apply the fix"),
			toolCallEntry("asst-1", "user-1", "apply-patch", {
				input: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-const alpha = 1;\n+const beta = 2;",
			}),
		]);

		const trace = flattenSessionTrace(fixture.file);
		assert.match(trace, /\[Command\] apply-patch\n--- a\/src\/a\.ts/);
		assert.match(trace, /\+const beta = 2;/);
	});

	void it("reads a patch tool's diff from `patch` when it has no `input`", () => {
		const fixture = writeSession(dir, "patch-key.jsonl", [
			userEntry("user-1", null, "Apply the fix"),
			toolCallEntry("asst-1", "user-1", "apply-patch", { patch: "@@ -1 +1 @@\n-old line\n+new line" }),
		]);

		const trace = flattenSessionTrace(fixture.file);
		assert.match(trace, /\[Command\] apply-patch\n@@ -1 \+1 @@\n-old line\n\+new line/);
	});

	void it("shows only the name for a patch tool call that carries no diff", () => {
		const fixture = writeSession(dir, "patch-empty.jsonl", [
			userEntry("user-1", null, "Apply the fix"),
			toolCallEntry("asst-1", "user-1", "apply-patch", {}),
		]);

		const trace = flattenSessionTrace(fixture.file);
		assert.match(trace, /\[Command\] apply-patch$/m);
	});

	void it("renders a write call without content as a header over an empty added line", () => {
		const fixture = writeSession(dir, "write-empty.jsonl", [
			userEntry("user-1", null, "Create the file"),
			toolCallEntry("asst-1", "user-1", "write", { path: "empty.md" }),
		]);

		const trace = flattenSessionTrace(fixture.file);
		assert.match(trace, /\[Command\] write empty\.md\n\+$/m);
	});

	void it("drops assistant messages whose content is a bare string instead of a block array", () => {
		const fixture = writeSession(dir, "string-assistant.jsonl", [
			userEntry("user-1", null, "Go"),
			entry("asst-1", "user-1", {
				type: "message",
				message: { role: "assistant", content: "raw string content, not blocks" },
			}),
			textEntry("asst-2", "asst-1", "Visible answer."),
		]);

		const trace = flattenSessionTrace(fixture.file);
		assert.doesNotMatch(trace, /raw string content/);
		assert.match(trace, /Visible answer\./);
	});
});

void describe("flatten output-block and budget edges", () => {
	void it("emits [Output] for plain-string tool results", () => {
		const { file } = writeSession(createTestDir(), "plain-output.jsonl", [
			userEntry("a", null, "start"),
			entry("b", "a", {
				type: "message",
				message: { role: "toolResult", toolCallId: "tc-a", toolName: "run", content: "hello output" },
			}),
		]);

		const trace = flattenSessionTrace(file);

		assert.match(trace, /\[Output\]\nhello output/);
	});

	void it("array-content tool results map through blockText without inventing output blocks", () => {
		const { file } = writeSession(createTestDir(), "array-output.jsonl", [
			userEntry("a", null, "start"),
			toolResultEntry("b", "a", "tc-a", "run", [{ type: "text", text: "structured result" }]),
		]);

		const trace = flattenSessionTrace(file);

		assert.match(trace, /structured result/);
		assert.doesNotMatch(trace, /undefined/);
	});

	void it("a trace exactly at its total budget is not capped, and one more character is", () => {
		const dir = createTestDir();

		const traceWithLastOutput = (length: number) => {
			const outputs = [4000, 4000, 4000, 4000, 4000, length];

			const { file } = writeSession(dir, `budget-${length}.jsonl`, [
				userEntry("start", null, "start"),
				...outputs.map((size, index) =>
					toolResultEntry(`tool-${index}`, index === 0 ? "start" : `tool-${index - 1}`, "tc", "run", [
						{ type: "text", text: "x".repeat(size) },
					]),
				),
			]);

			return flattenSessionTrace(file);
		};

		const lastOutput = 1000 + TRACE_TOTAL_BUDGET - traceWithLastOutput(1000).length;
		const atBudget = traceWithLastOutput(lastOutput);

		assert.equal(atBudget.length, TRACE_TOTAL_BUDGET);
		assert.doesNotMatch(atBudget, /truncated/, "an exactly-fitting trace must not be truncated");
		assert.match(traceWithLastOutput(lastOutput + 1), /trace truncated/);
	});
});
