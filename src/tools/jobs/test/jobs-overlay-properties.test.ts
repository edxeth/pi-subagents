import * as fc from "fast-check";
import { Editor } from "@earendil-works/pi-tui";
import { FixtureTui } from "../../../../test/support/index.ts";
import { assert, describe, it } from "../../../../test/support/index.ts";
import type { OperatorStop } from "../../../runtime/background-jobs.ts";
import type { ListedJob } from "../jobs-tree.ts";
import { harness, job, KEYS, NOW, owner, settled } from "./jobs-overlay.fixture.ts";

const COLUMNS = 80;

const BUILDER = owner("api-builder", 1);

const OWN_JOB = job("j-000a", "running", NOW - 5000);

const CHILD_JOB = job("j-000b", "running", NOW - 4000, BUILDER);

const LATE_JOB = job("j-000c", "running", NOW - 3000, BUILDER);

const WHICH = ["own", "late", "child"] as const;

type Which = (typeof WHICH)[number];

type Action =
	| { t: "key"; key: keyof typeof KEYS }
	| { t: "type"; text: string }
	| { t: "resolve"; verdict: "sent" | "queued" | "error" }
	| { t: "leave" | "return"; which: Which }
	| { t: "end" | "stopping" }
	| { t: "tick" }
	| { t: "close" };

const single: fc.Arbitrary<Action> = fc.oneof(
	{
		weight: 4,
		arbitrary: fc.record({
			t: fc.constant("key"),
			key: fc.constantFrom("up", "down", "enter", "escape", "tab", "pageUp", "home", "end", "ctrlO"),
		}),
	},
	{ weight: 4, arbitrary: fc.record({ t: fc.constant("type"), text: fc.stringMatching(/^[abkm ]{1,4}$/) }) },
	{
		weight: 2,
		arbitrary: fc.record({ t: fc.constant("resolve"), verdict: fc.constantFrom("sent", "queued", "error") }),
	},
	{
		weight: 1,
		arbitrary: fc.record({ t: fc.constantFrom("leave", "return"), which: fc.constantFrom(...WHICH) }),
	},
	{ weight: 1, arbitrary: fc.record({ t: fc.constantFrom("end", "stopping") }) },
	{ weight: 1, arbitrary: fc.record({ t: fc.constant("tick") }) },
	{ weight: 1, arbitrary: fc.record({ t: fc.constant("close") }) },
);

const draft = fc.stringMatching(/^[ab]{1,3}$/);

// WARNING: these chunks build the interleavings single steps rarely reach: a sheet whose job leaves and returns while another job is selected, a double Enter, a receipt after close.
function key(name: keyof typeof KEYS) {
	return { t: "key", key: name } satisfies Action;
}

function typed(text: string) {
	return { t: "type", text } satisfies Action;
}

function topThenDown(downs: number) {
	const moves: Action[] = [key("up"), key("up"), ...Array.from({ length: downs }, () => key("down"))];

	return moves;
}

const chunk: fc.Arbitrary<Action[]> = fc.oneof(
	fc
		.record({ which: fc.constantFrom(...WHICH), text: draft })
		.map(({ which, text }) =>
			topThenDown(WHICH.indexOf(which)).concat([
				typed("m"),
				typed(text),
				{ t: "leave", which } satisfies Action,
				{ t: "return", which } satisfies Action,
				key("enter"),
			]),
		),
	fc
		.record({ text: draft, tab: fc.boolean() })
		.map(({ text, tab }) => topThenDown(0).concat([typed("k"), typed(text)], tab ? [key("tab")] : [], [key("enter")])),
	fc
		.record({ down: fc.integer({ min: 0, max: 2 }), which: fc.constantFrom(...WHICH) })
		.map(({ down, which }) => topThenDown(down).concat([{ t: "leave", which } satisfies Action])),
	draft.map((text) => [typed("m"), typed(text), key("enter"), key("enter")]),
	fc
		.record({ text: draft, verdict: fc.constantFrom<"sent" | "queued" | "error">("sent", "queued", "error") })
		.map(({ text, verdict }) => [
			typed("m"),
			typed(text),
			key("enter"),
			{ t: "close" } satisfies Action,
			{ t: "resolve", verdict } satisfies Action,
		]),
);

const actions = fc
	.array(fc.oneof({ weight: 3, arbitrary: single.map((step) => [step]) }, { weight: 1, arbitrary: chunk }), {
		maxLength: 24,
	})
	.map((steps) => steps.flat());

const PLAIN_THEME = {
	borderColor: (text: string) => text,
	selectList: {
		description: (text: string) => text,
		noMatch: (text: string) => text,
		scrollInfo: (text: string) => text,
		selectedPrefix: (text: string) => text,
		selectedText: (text: string) => text,
	},
};

interface ModelSheet {
	kind: "stop" | "message";
	key: Which;
	editor: Editor;
	wake: boolean;
	sending: boolean;
	gone: boolean;
}

interface ModelSend {
	sheet: ModelSheet;
}

interface Model {
	jobs: () => Which[];
	selected: Which | undefined;
	index: number;
	screen: "list" | "job";
	sheet: ModelSheet | undefined;
	sends: ModelSend[];
	closed: boolean;
}

function idOf(which: Which) {
	return which === "own" ? OWN_JOB.id : which === "late" ? LATE_JOB.id : CHILD_JOB.id;
}

function shownSheet(text: string) {
	const stop = /Stop Job (j-[0-9a-f]+)/.exec(text);
	const message = /Message .*\n.*Job (j-[0-9a-f]+) · j-[0-9a-f]+( · gone)?/.exec(text);

	return {
		stop: stop?.[1],
		message: message?.[1],
		gone: message?.[2] !== undefined,
	};
}

// WARNING: the model keeps its own list, selection, screen and sheet (with its own pi-tui Editor fed the same keys) from the documented behavior, and checks the overlay's frame and its calls against them after every step.
void describe("the /jobs overlay's state machine (property)", () => {
	void it("opens sheets on the selected job, stops and sends with the sheet's own job, text and reason, never sends twice, and lets a closed overlay do nothing", async () => {
		await fc.assert(
			fc.asyncProperty(actions, async (steps) => {
				const listed = { own: true, late: true, child: true, ended: false, stopping: false };

				const view = harness({
					own: [{ ...OWN_JOB }],
					members: [{ owner: BUILDER, running: true, jobs: [CHILD_JOB, LATE_JOB] }],
					columns: COLUMNS,
				});

				const ownJob = () =>
					({
						...OWN_JOB,
						state: listed.ended ? "exited" : "running",
						endedAt: listed.ended ? NOW : undefined,
						exitCode: listed.ended ? 0 : undefined,
						stopping: listed.stopping,
					}) satisfies ListedJob;

				const publish = () => {
					view.state.own = listed.own ? [ownJob()] : [];
					view.state.members = [
						{
							owner: BUILDER,
							running: true,
							jobs: [...(listed.child ? [CHILD_JOB] : []), ...(listed.late ? [LATE_JOB] : [])],
						},
					];
				};

				const model: Model = {
					jobs: () => WHICH.filter((which) => listed[which]),
					selected: "own",
					index: 0,
					screen: "list",
					sheet: undefined,
					sends: [],
					closed: false,
				};

				const reconcile = () => {
					const jobs = model.jobs();
					const at = model.selected === undefined ? -1 : jobs.indexOf(model.selected);

					if (at >= 0) model.index = at;
					else {
						model.index = Math.min(model.index, Math.max(0, jobs.length - 1));
						model.selected = jobs[model.index];
					}

					const sheet = model.sheet;

					if (sheet === undefined) return;
					const present = listed[sheet.key];

					if (sheet.kind === "stop") {
						if (!present || listed.ended || listed.stopping) model.sheet = undefined;
					} else sheet.gone = !present;
				};

				const openSheet = (kind: "stop" | "message") => {
					const which = model.selected;

					if (which === undefined) return;

					if (kind === "stop" && (which !== "own" || listed.ended || listed.stopping)) return;
					const editor = new Editor(new FixtureTui(COLUMNS, 40), PLAIN_THEME, { paddingX: 1 });

					editor.focused = true;
					model.sheet = { kind, key: which, editor, wake: true, sending: false, gone: false };
				};

				let rendersAtClose = 0;

				const pressKey = (data: string) => {
					const stops = view.stops.length;
					const sends = view.sends.length;
					const sheet = model.sheet;
					let expectStop: OperatorStop | undefined;
					let expectSend: string | undefined;

					if (model.closed) {
						view.press(data);

						return;
					}

					if (data === KEYS.ctrlAltB) model.closed = true;
					else if (sheet !== undefined) {
						if (data === KEYS.escape) model.sheet = undefined;
						else if (sheet.kind === "stop" && data === KEYS.tab) sheet.wake = !sheet.wake;
						else if (sheet.kind === "stop" && data === KEYS.enter) {
							const note = sheet.editor.getExpandedText().trim();

							expectStop = { by: "operator", wake: sheet.wake };

							if (note !== "") expectStop.note = note;
							model.sheet = undefined;
						} else if (sheet.kind === "message" && data === KEYS.enter) {
							const text = sheet.editor.getExpandedText().trim();

							if (!sheet.sending && text !== "" && !sheet.gone) {
								expectSend = text;
								sheet.sending = true;
								model.sends.push({ sheet });
							}
						} else if (sheet.kind === "stop" || !sheet.sending) {
							sheet.editor.handleInput(data);
							sheet.editor.render(COLUMNS);
						}
					} else if (data === KEYS.escape) {
						if (model.screen === "job") model.screen = "list";
						else model.closed = true;
					} else if (data === "k") openSheet("stop");
					else if (data === "m") openSheet("message");
					else if (model.screen === "list") {
						const jobs = model.jobs();

						if (data === KEYS.up || data === KEYS.down) {
							if (jobs.length > 0) {
								model.index = Math.max(0, Math.min(jobs.length - 1, model.index + (data === KEYS.up ? -1 : 1)));
								model.selected = jobs[model.index];
							}
						} else if (data === KEYS.enter && model.selected !== undefined) model.screen = "job";
					}

					view.press(data);

					if (model.closed && rendersAtClose === 0) rendersAtClose = view.tui.renderRequests;

					if (expectStop === undefined) assert.equal(view.stops.length, stops, "only Enter on a stop sheet stops");
					else {
						assert.equal(view.stops.length, stops + 1, "Enter on a stop sheet stops");
						assert.equal(view.stops.at(-1)?.id, idOf(sheet?.key ?? "own"), "the stop sheet's own job");
						assert.deepEqual(view.stops.at(-1)?.reason, expectStop, "the stop sheet's own reason");
						reconcile();
					}

					if (expectSend === undefined) assert.equal(view.sends.length, sends, "nothing else sends");
					else {
						assert.equal(view.sends.length, sends + 1, "Enter sends the message sheet's text");
						assert.equal(view.sends.at(-1)?.job.id, idOf(sheet?.key ?? "own"), "the message sheet's own job");
						assert.equal(view.sends.at(-1)?.text, expectSend, "the message sheet's own text");
					}
				};

				const compare = () => {
					if (model.closed) {
						assert.equal(view.tui.renderRequests, rendersAtClose, "a closed overlay requests no render");
						assert.equal(view.timers.size, 0, "a closed overlay keeps no timer");
						assert.ok(
							view.sends.every((send) => send.signal.aborted),
							"a closed overlay waits for no receipt",
						);
						assert.deepEqual(view.lines(), []);

						return;
					}

					if (model.screen === "job" && model.selected === undefined) model.screen = "list";
					const text = view.text();
					const seen = shownSheet(text);
					const sheet = model.sheet;

					assert.equal(seen.stop, sheet?.kind === "stop" ? idOf(sheet.key) : undefined, "the stop sheet shown");
					assert.equal(
						seen.message,
						sheet?.kind === "message" ? idOf(sheet.key) : undefined,
						"the message sheet shown",
					);

					if (sheet?.kind === "message") assert.equal(seen.gone, sheet.gone, "the sheet says gone");
					const rows = text.split("\n");

					if (model.selected === undefined) assert.match(text, /No background jobs\./);
					else if (model.screen === "list") {
						assert.match(rows.find((row) => row.startsWith("▌")) ?? "", new RegExp(`Job ${idOf(model.selected)}`));
					} else assert.match(rows[3] ?? "", new RegExp(`Job ${idOf(model.selected)}`), "the job view's job");
				};

				for (const step of steps) {
					if (step.t === "key") pressKey(KEYS[step.key]);
					else if (step.t === "type") {
						for (const char of step.text) pressKey(char);
					} else if (step.t === "close") pressKey(KEYS.ctrlAltB);
					else if (step.t === "resolve") {
						const index = view.sends.findIndex((send) => !send.signal.aborted || model.closed);
						const pending = view.sends[index];
						const from = model.sends[index];

						if (pending !== undefined && from !== undefined) {
							view.sends.splice(index, 1);
							model.sends.splice(index, 1);
							pending.resolve({ kind: step.verdict, text: step.verdict === "error" ? "Not sent: busy" : "Sent to x" });
							// oxlint-disable-next-line no-await-in-loop -- each receipt settles before the next step reads the frame
							await settled();

							if (!model.closed) {
								from.sheet.sending = false;

								if (model.sheet === from.sheet && step.verdict !== "error") model.sheet = undefined;
							}
						}
					} else if (step.t === "tick") {
						view.advance(1000);
						reconcile();
					} else {
						if (step.t === "leave") listed[step.which] = false;
						else if (step.t === "return") listed[step.which] = true;
						else if (step.t === "end") listed.ended = true;
						else listed.stopping = true;
						publish();
						view.signals()[0]?.jobs();
						view.advance(1000);

						if (!model.closed) reconcile();
					}

					compare();
				}
			}),
			{ numRuns: 300 },
		);
	});
});
