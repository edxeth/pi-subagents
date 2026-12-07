import {
	currentRunId,
	type MoveCommitter,
	registerForegroundCall,
	resetForegroundBashForTest,
	setBashUnavailable,
} from "../../../runtime/foreground-bash-calls.ts";
import type { CheckedLetter } from "../../../runtime/letter-sender-bridge.ts";
import type { ChildStateRead } from "../../../session/child-state-sidecar.ts";
import { afterEach, assert, describe, it } from "../../../../test/support/index.ts";
import { childStateFixture } from "../../../../test/support/observation-sessions.ts";
import { rendererTheme } from "../../../../test/support/theme.ts";
import { FixtureTui } from "../../../../test/support/index.ts";
import { type MoveDeps, moveForegroundRow } from "../foreground-move-route.ts";
import { refreshSheet, type Sheet, sheetEditor } from "../jobs-sheets.ts";
import { ownJobs } from "../jobs-source.ts";
import type { ListedJob } from "../jobs-tree.ts";
import { job, owner } from "./jobs-overlay.fixture.ts";

const SAME_ID_FOR_EVERY_CALL = "call-1";

const FIRST_START = 1_000;

const LATER_START = 2_000;

function committer(commits: string[]) {
	return {
		prepare: async () => {},
		commit: (request) => {
			commits.push(`${request.callId}@${request.startedAt}`);

			return { moved: false, reason: "test commit" };
		},
	} satisfies MoveCommitter;
}

function childRow(startedAt: number) {
	return {
		...job(SAME_ID_FOR_EVERY_CALL, "running", startedAt, { ...owner("worker", 1), inbox: "/inboxes/worker" }),
		title: undefined,
		foreground: { callId: SAME_ID_FOR_EVERY_CALL, runId: undefined, nested: false },
	} satisfies ListedJob;
}

function stateWithCallAt(startedAt: number) {
	const tool = {
		id: SAME_ID_FOR_EVERY_CALL,
		name: "bash",
		args: '{"command":"npm test"}',
		startedAt,
		movable: true as const,
	};

	return () => ({ kind: "ok", raw: "", state: childStateFixture({ runningTools: [tool] }) }) satisfies ChildStateRead;
}

void describe("a move from the /jobs overlay binds to the call the row showed, not to a later call with its id (review F3)", () => {
	afterEach(() => resetForegroundBashForTest());

	void it("moves nothing in this session when a later call of the same run took the row's call id", async () => {
		resetForegroundBashForTest();
		setBashUnavailable(undefined);
		const commits: string[] = [];
		const call = { callId: SAME_ID_FOR_EVERY_CALL, runId: currentRunId(), command: "npm test", parentId: undefined };
		const end = registerForegroundCall({ ...call, startedAt: FIRST_START }, committer(commits));
		const [row] = ownJobs();

		assert.ok(row?.foreground);
		end();
		registerForegroundCall({ ...call, startedAt: LATER_START }, committer(commits));

		const result = await moveForegroundRow(row, "", { letters: undefined });

		assert.deepEqual(result, { kind: "error", text: "Not moved: that bash call is no longer running" });
		assert.deepEqual(commits, []);
	});

	void it("names the start of the child's call in the letter's target, and sends nothing when the state file shows a later call with that id", async () => {
		const targets: CheckedLetter["target"][] = [];

		const letters: MoveDeps["letters"] = async (letter) => {
			targets.push(letter.target);

			return { receipt: { verdict: "queued", text: "queued", messageId: "m-0000aaaa" } };
		};

		const stale = await moveForegroundRow(childRow(FIRST_START), "", {
			letters,
			readState: stateWithCallAt(LATER_START),
		});

		assert.deepEqual(stale, { kind: "error", text: "Not moved: that bash call is no longer running" });
		assert.equal(targets.length, 0, "nothing was sent");

		await moveForegroundRow(childRow(FIRST_START), "", { letters, readState: stateWithCallAt(FIRST_START) });
		assert.deepEqual(targets, [{ callId: SAME_ID_FOR_EVERY_CALL, startedAt: FIRST_START }]);
	});

	void it("keeps the move sheet on the call it opened on through refreshes: a later call with its id closes it", () => {
		const opened = childRow(FIRST_START);
		const editor = sheetEditor(new FixtureTui(80, 24), rendererTheme());

		const sheet: Sheet = { kind: "move", serial: 1, job: opened, editor, sending: false };

		assert.equal(refreshSheet(sheet, [childRow(FIRST_START)]), undefined);
		assert.equal(refreshSheet(sheet, [childRow(LATER_START)]), "already ended");
		assert.equal(sheet.job.startedAt, FIRST_START);

		const sending: Sheet = { ...sheet, sending: true };

		assert.equal(refreshSheet(sending, [childRow(LATER_START)]), undefined);
		assert.equal(sending.job.startedAt, FIRST_START, "a move in flight keeps the row it sent");
	});
});
