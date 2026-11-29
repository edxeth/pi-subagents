import type { JsonObject } from "../../session/session-json.ts";
import { listPage } from "../../runtime/child-history-list.ts";
import { compileSearch } from "../../session/search-pattern.ts";
import { assert, describe, it } from "../../../test/support/index.ts";
import { historyScope } from "../../../test/support/history-scope.ts";
import { ObservationSession, textBlock, toolCallBlock } from "../../../test/support/observation-sessions.ts";
import { displayStep, openDisplay } from "../subagent-status-display-build.ts";

function opened(session: ObservationSession, number: string) {
	const scope = historyScope(session);
	const entry = scope.index.byNumber.get(number);

	if (!entry) throw new Error(`no entry ${number}`);

	return openDisplay(scope, entry, "worker");
}

function nestedSession(call: JsonObject) {
	const session = new ObservationSession();
	session.assistant([toolCallBlock("cm", "codemode", { code: "x" })]);
	session.toolResultWith("cm", "codemode", [textBlock("done")], { nestedCalls: { complete: false, calls: [call] } });

	return session;
}

void describe("opened step: the user sees the content the agent's page has (review F3)", () => {
	void it("shows a prompt and a reply in full, not only their one-line label", () => {
		const session = new ObservationSession();
		session.user("line one\nline two\nimportant last line");
		session.assistant([textBlock("first\nsecond\nlast crucial line")]);

		assert.deepEqual(opened(session, "1").output?.lines, ["line one", "line two", "important last line"]);
		assert.deepEqual(opened(session, "2").output?.lines, ["first", "second", "last crucial line"]);
	});

	void it("shows a nested call's error text and the note that Pi omitted its arguments", () => {
		const session = nestedSession({
			id: "cm/1",
			name: "read",
			argumentsBytes: 9000,
			status: "error",
			error: "nested specific failure",
		});

		const lines = opened(session, "1.1").output?.lines ?? [];

		assert.ok(lines.includes("nested specific failure"), JSON.stringify(lines));
		assert.ok(
			lines.some((line) => line.startsWith("arguments: omitted by Pi")),
			JSON.stringify(lines),
		);
	});

	void it("lists the arguments besides the command", () => {
		const session = new ObservationSession();
		session.assistant([toolCallBlock("c", "bash", { command: "npm test", timeout: 30, cwd: "/work" })]);
		session.toolResult("c", "bash", "ok");

		assert.deepEqual(opened(session, "1").args, ["timeout: 30", "cwd: /work"]);
	});
});

void describe("step rows keep the diagnostics of the agent's list (review F4)", () => {
	void it("marks an incomplete nested record, omitted arguments, no recorded output and an abandoned branch", () => {
		const session = nestedSession({ id: "cm/1", name: "read", argumentsBytes: 9000, status: "ok" });
		const scope = historyScope(session);
		const top = scope.index.byNumber.get("1");
		const nested = scope.index.byNumber.get("1.1");

		if (!top || !nested) throw new Error("missing entries");

		assert.match(displayStep(scope, top).note, /nested record incomplete/);
		assert.match(displayStep(scope, nested).note, /no output recorded/);
		assert.match(displayStep(scope, nested).note, /arguments omitted/);
		assert.match(displayStep({ ...scope, active: new Set() }, top).note, /abandoned/);
	});

	void it("carries the partly-searched note of a search hit into its row", async () => {
		const session = new ObservationSession();

		for (let n = 0; n < 12; n++) session.user(`${"a".repeat(40)}!`);
		const scope = historyScope(session);
		const compiled = compileSearch("^(a+)+$");

		if (compiled.kind !== "ok") throw new Error(compiled.message);
		const page = await listPage(scope, { range: undefined, pattern: compiled.pattern }, 16_000);

		assert.match(page.lines[0] ?? "", /partly searched/);
		assert.match(
			displayStep(scope, page.shown[0].entry, page.shown[0].match, page.shown[0].note).note,
			/partly searched/,
		);
	});
});
