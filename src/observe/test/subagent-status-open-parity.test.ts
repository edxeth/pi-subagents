import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { openPage } from "../history/child-history-open.ts";
import { OPEN_PAGE_BYTES } from "../../text/open-page.ts";
import type { JsonObject } from "../../session/session-json.ts";
import type { StatusDetails } from "../subagent-status-display.ts";
import { openDisplay } from "../subagent-status-display-build.ts";
import { renderStatusResult } from "../subagent-status-render.ts";
import { assert, describe, it } from "../../../test/support/index.ts";
import { historyScope } from "../../../test/support/history-scope.ts";
import { ObservationSession, toolCallBlock } from "../../../test/support/observation-sessions.ts";
import { RENDER_KEY_HINTS, rendererTheme } from "../../../test/support/theme.ts";
import { stripAnsi } from "../../../test/support/overlay-harness.ts";

const WIDE = 6000;

const CUT_MARK = /… cut/;

const LABEL = /^(arguments|output( \(error\))?|[a-z_]+):$/;

const HEADER_KEYS = /^(command|code|content|path|file_path): /;

async function opened(tool: string, args: JsonObject, output: string) {
	const session = new ObservationSession();
	session.assistant([toolCallBlock("c", tool, args)]);
	session.toolResult("c", tool, output);
	const scope = historyScope(session);
	const entry = scope.index.byNumber.get("1");

	if (!entry) throw new Error("no entry 1");

	const result = await openPage(
		scope,
		{ number: "1", cursor: undefined, pattern: undefined, context: 0 },
		OPEN_PAGE_BYTES + 1024,
	);

	if (result.kind !== "ok") throw new Error(result.message);
	const display = openDisplay(scope, entry, "worker", result.page.cut);

	const view = renderStatusResult(
		{ content: [], details: { display } } satisfies AgentToolResult<StatusDetails | undefined>,
		{ expanded: true },
		rendererTheme(),
		{ ...RENDER_KEY_HINTS, args: { who: "worker" } },
		(code) => code.split("\n"),
	);

	return { page: result.page, rendered: stripAnsi(view.render(WIDE).join("\n")) };
}

function pageContent(lines: string[]) {
	return lines.slice(1).flatMap((line) => {
		if (line.startsWith("… cut:")) return [];

		const text = line
			.replace(/^\s*\d+│ /, "")
			.replace(/^…/, "")
			.replace(/…$/, "");

		return text === "" || LABEL.test(text) ? [] : [text.replace(HEADER_KEYS, "")];
	});
}

async function assertUserSeesThePage(tool: string, args: JsonObject, output: string) {
	const { page, rendered } = await opened(tool, args, output);

	for (const text of pageContent(page.lines)) {
		assert.ok(rendered.includes(text), `the expanded view lacks page text ${JSON.stringify(text.slice(0, 120))}`);
	}

	if (CUT_MARK.test(rendered) || /cut at \d+ chars/.test(rendered)) {
		assert.notEqual(page.next, undefined, "a cut in the user view has a cursor that reaches it");
	}

	return { page, rendered };
}

void describe("expanded opened step shows everything the agent's default page has (review F3)", () => {
	void it("shows a write's content besides the path in the header", async () => {
		const { rendered } = await assertUserSeesThePage(
			"write",
			{ path: "/tmp/example", content: "SECRET_WRITTEN_CONTENT" },
			"Wrote file",
		);

		assert.match(rendered, /SECRET_WRITTEN_CONTENT/);
	});

	void it("shows a long path in full below a cut header", async () => {
		const path = `${"/a".repeat(120)}/target.py`;
		const { rendered } = await assertUserSeesThePage("read", { path }, "ok");

		assert.ok(rendered.includes(path));
	});

	void it("does not cut a 2,500-character output line that the page has whole", async () => {
		const { page, rendered } = await assertUserSeesThePage(
			"bash",
			{ command: "echo ok" },
			`${"A".repeat(2500)}CRUCIAL_END`,
		);

		assert.equal(page.next, undefined);
		assert.match(rendered, /CRUCIAL_END/);
	});

	void it("shows the tail of a long output, as the page's head and tail do", async () => {
		const output = Array.from({ length: 1000 }, (_, row) => (row === 999 ? "TAIL_MARKER" : `row-${row}`)).join("\n");
		const { page, rendered } = await assertUserSeesThePage("bash", { command: "echo ok" }, output);

		assert.notEqual(page.next, undefined);
		assert.match(rendered, /TAIL_MARKER/);
	});

	void it("shows the tail of written content longer than the page", async () => {
		const content = Array.from({ length: 2000 }, (_, row) => `line ${row} ${"z".repeat(10)}`).join("\n");

		await assertUserSeesThePage("write", { path: "/tmp/big.txt", content }, "Wrote file");
	});

	void it("shows a single 33,000-character output line's head and tail, with the cursor reaching the cut", async () => {
		const { rendered } = await assertUserSeesThePage(
			"bash",
			{ command: "echo hi", timeout: 30 },
			`HEAD_MARK${"X".repeat(33_000)}END_MARK`,
		);

		assert.match(rendered, /HEAD_MARK/);
		assert.match(rendered, /END_MARK/);
		assert.match(rendered, /timeout: 30/);
	});

	void it("marks long code as cut where the page cuts it, with a cursor that reads on", async () => {
		const command = Array.from({ length: 2000 }, (_, line) => `echo ${line} ${"y".repeat(20)}`).join("\n");
		const { page, rendered } = await assertUserSeesThePage("bash", { command }, "ok");

		assert.notEqual(page.next, undefined);
		assert.match(rendered, CUT_MARK);
		assert.match(rendered, /echo 1999 y/);
	});
});
