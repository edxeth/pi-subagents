import { movingState } from "../../../messaging/receipt-state.ts";
import type { ChildStateRead } from "../../../child-state/child-state-sidecar.ts";
import { writeMoveReceipt } from "../../../messaging/inbox.ts";
import { assert, createTestDir, describe, it, join } from "../../../../test/support/index.ts";
import { childStateFixture } from "../../../../test/support/observation-sessions.ts";
import { type MoveDeps, moveForegroundRow } from "../foreground-move-route.ts";
import type { ListedJob } from "../jobs-tree.ts";
import { harness, job, KEYS, NOW, owner, settled } from "./jobs-overlay.fixture.ts";

const BUILDER = owner("api-builder", 1);

const INVOCATION = "0123456789abcdef0123456789abcdef";

const LIMIT =
	"It keeps running as a job of api-builder, which gets its exit message. It cannot be stopped from here, and without exec_command api-builder cannot stop it either: it ends by itself, at its own timeout, or with api-builder.";

function childCall() {
	return {
		...job("toolu_02", "running", NOW, BUILDER),
		title: undefined,
		command: "make all",
		logPath: "",
		plainStop: true,
		foreground: { callId: "toolu_02", runId: undefined, nested: false, invocation: INVOCATION },
	} satisfies ListedJob;
}

const READ_STATE = () =>
	({
		kind: "ok",
		raw: "",
		state: childStateFixture({
			runningTools: [{ id: "toolu_02", name: "bash", args: "{}", startedAt: NOW, movable: INVOCATION }],
		}),
	}) satisfies ChildStateRead;

function sheetOn(columns: number, rows: number) {
	const view = harness({ columns, rows, members: [{ owner: BUILDER, running: true, jobs: [childCall()] }] });

	view.press("b");

	return view;
}

function showsLimit(view: ReturnType<typeof harness>) {
	return view.text().replace(/\s+/g, " ").includes(LIMIT);
}

void describe("the move sheet never hides its limit while Enter moves (review F12)", () => {
	void it("keeps the whole limit in view beside a long draft, giving up the editor's upper rows", () => {
		const view = sheetOn(60, 20);

		view.type(Array.from({ length: 120 }, (_, index) => `word${index} `).join(""));
		assert.ok(showsLimit(view), view.text());
		assert.match(view.text(), /word119/, "the draft's end, where the cursor is, stays");
		view.press(KEYS.enter);
		assert.equal(view.moves.length, 1);
	});

	void it("keeps the limit on a short terminal by dropping the title first, and moves", () => {
		const view = sheetOn(60, 18);
		const text = view.text();

		assert.ok(showsLimit(view), text);
		assert.doesNotMatch(text, /Move to the background make all/, "the title gave way first");
		view.press(KEYS.enter);
		assert.equal(view.moves.length, 1);
	});

	void it("moves nothing on a terminal too short for the limit, and says why", async () => {
		const view = sheetOn(44, 14);

		assert.equal(showsLimit(view), false);
		view.press(KEYS.enter);
		await settled();
		assert.deepEqual(view.moves, []);
		assert.match(view.text(), /Not moved: make the terminal taller/);
	});

	void it("moves nothing on Enter before a render drew the sheet, after typing, or after a resize, and says why", async () => {
		const view = sheetOn(44, 30);

		view.press(KEYS.enter);
		await settled();
		assert.deepEqual(view.moves, [], "b then Enter before the next render");
		assert.match(view.text().replace(/\s+/g, " "), /Not moved: what the move means was not on screen yet/);
		assert.ok(showsLimit(view));
		view.type("x");
		view.press(KEYS.enter);
		assert.deepEqual(view.moves, [], "a draft change since the render");
		assert.ok(showsLimit(view));
		view.tui.terminal.rows = 29;
		view.press(KEYS.enter);
		assert.deepEqual(view.moves, [], "a resize since the render");
		assert.ok(showsLimit(view));
		view.press(KEYS.enter);
		assert.equal(view.moves.length, 1, "Enter after the render that drew the limit moves");
	});

	void it("keeps 'cannot be stopped' in a 44-column, two-row result of a child's move without exec_command", async () => {
		const view = sheetOn(44, 30);

		assert.ok(showsLimit(view));
		view.press(KEYS.enter);
		const [move] = view.moves;

		assert.ok(move);
		const receipts = join(createTestDir(), "inbox");
		const row = { ...move.job, owner: { ...BUILDER, inbox: receipts } };

		const letters: MoveDeps["letters"] = async () => {
			writeMoveReceipt(receipts, "m-0000aaaa", {
				moved: true,
				callId: "toolu_02",
				jobId: "j-3f2a",
				command: "make all",
				ranMs: 5,
				nested: false,
				otherCalls: [],
				stoppable: false,
			});

			return { receipt: { verdict: "accepted", text: "ok", state: movingState([]), messageId: "m-0000aaaa" } };
		};

		move.resolve(
			await moveForegroundRow(row, "", { letters, readState: READ_STATE, receiptWait: { timeoutMs: 50, pollMs: 5 } }),
		);
		await settled();
		const result = view.text().split("\n").slice(-3).join(" ");

		assert.match(result, /cannot be stopped/, result);
	});
});
