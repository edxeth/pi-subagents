import { visibleWidth } from "@earendil-works/pi-tui";
import { assert, describe, it } from "../../../../test/support/index.ts";
import { stripAnsi } from "../../../../test/support/overlay-harness.ts";
import { jobLog } from "../jobs-source.ts";
import { jobGroups, type JobOwner, type ListedJob } from "../jobs-tree.ts";
import {
	harness,
	hasControlCharacters,
	job,
	KEYS,
	logOf,
	NOW,
	owner,
	paste,
	settled,
	withoutStyles,
} from "./jobs-overlay.fixture.ts";

const EDITOR_CURSOR = new RegExp(
	`${String.fromCharCode(27)}_pi:[^${String.fromCharCode(7, 27)}]*(?:${String.fromCharCode(7)}|${String.fromCharCode(27)}\\\\)`,
	"g",
);

function call(id: string, command: string, startedAt: number, callOwner: JobOwner = { kind: "own" }, nested = false) {
	return {
		...job(id, "running", startedAt, callOwner),
		title: undefined,
		command,
		logPath: "",
		plainStop: true,
		foreground: {
			callId: id,
			runId: callOwner.kind === "own" ? 3 : undefined,
			nested,
			invocation: `${id}-0123456789abcdef0123456789abcdef`,
		},
	} satisfies ListedJob;
}

const OWN_CALL = call("toolu_01", "npm run build\nnpm test", NOW - 125_000);

void describe("/jobs overlay: foreground bash calls", () => {
	void it("lists each member's running foreground calls above its jobs, marked fg, with the command's first line and the elapsed time", () => {
		const builder = owner("api-builder", 1);

		const view = harness({
			columns: 70,
			own: [job("j-0001", "running", NOW - 9000), OWN_CALL],
			members: [
				{
					owner: builder,
					running: true,
					jobs: [job("j-0002", "running", NOW - 3000, builder), call("toolu_02", "make all", NOW - 4000, builder)],
				},
			],
		});

		const rows = view.text(70).split("\n");
		const at = (pattern: RegExp) => rows.findIndex((row) => pattern.test(row));

		assert.match(rows[at(/fg npm run build/)] ?? "", /fg npm run build\s+2m 5s/);
		assert.ok(
			at(/this session/) < at(/fg npm run build/) && at(/fg npm run build/) < at(/Job j-0001/),
			"above this session's jobs",
		);
		assert.ok(at(/api-builder/) < at(/fg make all/) && at(/fg make all/) < at(/Job j-0002/), "above the member's jobs");
	});

	void it("counts a foreground call alone as something to show, so the overlay opens without a job", () => {
		assert.equal(jobGroups([OWN_CALL], []).length, 1);
		const builder = owner("api-builder", 1);

		assert.equal(
			jobGroups([], [{ owner: builder, running: true, jobs: [call("toolu_02", "ls", NOW, builder)] }]).length,
			1,
		);
		assert.doesNotMatch(harness({ own: [OWN_CALL] }).text(), /No background jobs/);
	});

	void it("shows the command and what output is known in the call's view: this session's output stays in the chat, a subagent's last output comes from its state file", () => {
		const builder = owner("api-builder", 1);
		const childCall = { ...call("toolu_02", "make all", NOW - 4000, builder), stateTail: "compiling 412 of 980\n" };

		const view = harness({
			columns: 70,
			own: [OWN_CALL],
			members: [{ owner: builder, running: true, jobs: [childCall] }],
			log: jobLog,
		});

		view.press(KEYS.enter);
		const own = view.text(70);

		assert.match(own, /npm run build/);
		assert.match(own, /npm test/);
		assert.match(own, /foreground bash call · running 2m 5s/);
		assert.match(own, /its output shows in the chat/);
		assert.doesNotMatch(own, /k stop|m message/, "a call is no job: no stop and no message");
		assert.match(own, /b background/);
		view.press(KEYS.escape, KEYS.down, KEYS.enter);
		const child = view.text(70);

		assert.match(child, /make all/);
		assert.match(child, /compiling 412 of 980/);
	});

	void it("moves this session's call with b and Enter, with the typed note, and hands the selection to its job", async () => {
		const view = harness({ own: [OWN_CALL, job("j-0001", "running", NOW - 9000)] });

		view.press("b");
		const sheet = view.text().replace(/\s+/g, " ");

		assert.match(sheet, /Move to the background npm run build/);
		assert.match(sheet, /k stops it there/);
		assert.match(sheet, /Enter move · Esc cancel/);
		view.type("look at the lock");
		view.text();
		view.press(KEYS.enter);
		assert.equal(view.moves.length, 1);
		assert.equal(view.moves[0]?.job.id, "toolu_01");
		assert.equal(view.moves[0]?.note, "look at the lock");
		assert.match(view.text(), /moving…/);
		view.press(KEYS.enter);
		assert.equal(view.moves.length, 1, "Enter while moving sends nothing more");
		view.state.own = [job("j-3f2a", "running", OWN_CALL.startedAt), job("j-0001", "running", NOW - 9000)];
		view.signals()[0]?.jobs();
		assert.match(view.text(), /moving…/, "the row's end under a move in flight keeps the sheet");
		view.moves[0]?.resolve({ kind: "sent", text: "Moved to the background: job j-3f2a", jobId: "j-3f2a" });
		await settled();
		const after = view.text();

		assert.match(after, /Moved to the background: job j-3f2a/);
		assert.doesNotMatch(after, /fg npm run build/);
		view.advance(3000);
		assert.match(
			view
				.text()
				.split("\n")
				.find((row) => row.startsWith("▌")) ?? "",
			/Job j-3f2a/,
			"the moved job is selected",
		);
		assert.match(view.text(), /k stop/, "and stops like any job");
		assert.match(view.text(), /m message/);
	});

	void it("states the limit before a subagent's call is moved, and reports the child's receipt", async () => {
		const builder = owner("api-builder", 1);

		const view = harness({
			columns: 60,
			members: [{ owner: builder, running: true, jobs: [call("toolu_02", "make all", NOW, builder)] }],
		});

		view.press("b");
		const sheet = view.text().replace(/\s+/g, " ");

		assert.match(
			sheet,
			/cannot be stopped from here, and without exec_command api-builder cannot stop it either: it ends by itself, at its own timeout, or with api-builder\./,
		);
		view.press(KEYS.enter);
		assert.equal(view.moves[0]?.note, "", "the note is optional");
		view.moves[0]?.resolve({ kind: "queued", text: "Queued for api-builder" });
		await settled();
		assert.match(view.text(), /Queued for api-builder/);
	});

	void it("keeps the sheet and its draft after a refusal while the row is listed", async () => {
		const view = harness({ own: [OWN_CALL] });

		view.press("b");
		view.type("note");
		view.text();
		view.press(KEYS.enter);
		view.moves[0]?.resolve({ kind: "error", text: "Not moved: the message is 3000 bytes" });
		await settled();
		assert.match(view.text(), /Not moved: the message is 3000 bytes/);
		view.advance(3000);
		assert.match(view.text(), /Move to the background/);
		assert.match(view.text(), /note/);
	});

	void it("shows a deeper member's call read-only: no b, a hint that only a direct parent can move a command, and b explains", () => {
		const seed = owner("seed", 2, "lead");

		const view = harness({
			columns: 90,
			members: [{ owner: seed, running: true, jobs: [call("toolu_03", "sleep 60", NOW, seed)] }],
		});

		assert.match(view.text(90), /only its direct parent can move a command/);
		assert.doesNotMatch(view.text(90), /b background/);
		view.press("b");
		assert.match(view.text(90), /Not moved: only its direct parent can move a command/);
		assert.doesNotMatch(view.text(90), /Move to the background/);
		assert.deepEqual(view.moves, []);
	});

	void it("closes the move sheet with already ended when its call ends while it is open, and moves nothing", () => {
		const view = harness({ own: [OWN_CALL, job("j-0001", "running", NOW)] });

		view.press("b");
		view.type("x");
		view.state.own = [job("j-0001", "running", NOW)];
		view.signals()[0]?.jobs();
		assert.doesNotMatch(view.text(), /Move to the background/);
		assert.match(view.text(), /already ended/);
		view.press(KEYS.enter);
		assert.deepEqual(view.moves, []);
	});

	void it("moves with the pasted note itself and escapes direction marks before the editor paints them", () => {
		const view = harness({ own: [OWN_CALL] });
		const pasted = "p".repeat(1100);

		view.press("b", paste(pasted));
		view.text();
		view.press(KEYS.enter);
		assert.equal(view.moves[0]?.note, pasted);

		const marks = harness({ own: [OWN_CALL] });

		marks.press("b", paste("a\u202eb\u2028c"), "\u2066");
		const frame = withoutStyles(marks.lines().join("\n")).replace(EDITOR_CURSOR, "");

		assert.equal(hasControlCharacters(frame), false, frame);
		marks.press(KEYS.enter);
		assert.equal(marks.moves[0]?.note, "a\\u202eb\\u2028c\\u2066");
	});

	void it("fits the move sheet in a 44x30 terminal and keeps its editor and hints on a short one, where Enter moves only with the whole limit in view (review F12)", () => {
		const builder = owner("api-builder", 1);

		for (const rows of [30, 16, 14]) {
			const view = harness({
				columns: 44,
				rows,
				members: [{ owner: builder, running: true, jobs: [call("toolu_02", "x".repeat(300), NOW, builder)] }],
				log: () => logOf(Array.from({ length: 80 }, (_, index) => `row ${index}`)),
			});

			view.press(KEYS.enter, "b");
			const frame = view.lines();
			const text = frame.map(stripAnsi).join("\n");

			assert.ok(frame.length <= rows - 5 || rows < 18, `${rows} rows: ${frame.length}`);
			assert.ok(
				frame.every((line) => visibleWidth(line) === 44),
				`${rows} rows: every row fits 44 columns`,
			);
			assert.match(text, /Enter move {2}· {2}Esc cancel/, `${rows} rows`);
			assert.match(text, /note for the agent/, `${rows} rows: the editor stays`);
			const limitShown = text.replace(/\s+/g, " ").includes("or with api-builder.") && /It keeps running/.test(text);

			view.press(KEYS.enter);
			assert.equal(view.moves.length, limitShown ? 1 : 0, `${rows} rows: Enter moves only with the limit in view`);
		}
	});
});
