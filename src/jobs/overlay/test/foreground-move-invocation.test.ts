import {
	currentRunId,
	type PrepareMove,
	registerForegroundCall,
	setBashUnavailable,
} from "../../../child-state/foreground-bash-calls.ts";
import type { CheckedLetter } from "../../../messaging/letter-sender-bridge.ts";
import type { ChildStateRead } from "../../../child-state/child-state-sidecar.ts";
import { afterEach, assert, describe, it } from "../../../../test/support/index.ts";
import { childStateFixture } from "../../../../test/support/observation-sessions.ts";
import { rendererTheme } from "../../../../test/support/theme.ts";
import { FixtureTui } from "../../../../test/support/index.ts";
import { type MoveDeps, moveForegroundRow } from "../foreground-move-route.ts";
import { refreshSheet, type Sheet, sheetEditor } from "../jobs-sheets.ts";
import { ownJobs } from "../jobs-source.ts";
import type { ListedJob } from "../jobs-tree.ts";
import { job, owner } from "./jobs-overlay.fixture.ts";
import { resetRuntimeSlots } from "../../../../test/support/runtime-slots.ts";

const SAME_ID_FOR_EVERY_CALL = "call-1";

const SAME_MILLISECOND = 1_000;

const FIRST = "0123456789abcdef0123456789abcdef";

const LATER = "fedcba9876543210fedcba9876543210";

function committer(commits: string[], name: string) {
	const prepareMove: PrepareMove = async () => () => {
		commits.push(name);

		return { moved: false, reason: "test commit" };
	};

	return prepareMove;
}

function childRow(invocation: string) {
	return {
		...job(SAME_ID_FOR_EVERY_CALL, "running", SAME_MILLISECOND, { ...owner("worker", 1), inbox: "/inboxes/worker" }),
		title: undefined,
		foreground: { callId: SAME_ID_FOR_EVERY_CALL, runId: undefined, nested: false, invocation },
	} satisfies ListedJob;
}

function stateWithCall(invocation: string) {
	const tool = {
		id: SAME_ID_FOR_EVERY_CALL,
		name: "bash",
		args: '{"command":"npm test"}',
		startedAt: SAME_MILLISECOND,
		movable: invocation,
	};

	return () => ({ kind: "ok", raw: "", state: childStateFixture({ runningTools: [tool] }) }) satisfies ChildStateRead;
}

void describe("a move from the /jobs overlay binds to the invocation the row showed, not to a later call with its id and start (review F3)", () => {
	afterEach(() => resetRuntimeSlots("foregroundBash"));

	void it("moves nothing in this session when a later call of the same run took the row's call id in the same millisecond", async () => {
		resetRuntimeSlots("foregroundBash");
		setBashUnavailable(undefined);
		const commits: string[] = [];

		const call = {
			callId: SAME_ID_FOR_EVERY_CALL,
			runId: currentRunId(),
			command: "npm test",
			parentId: undefined,
			startedAt: SAME_MILLISECOND,
		};

		const end = registerForegroundCall(call, committer(commits, "A"));
		const [row] = ownJobs();

		assert.ok(row?.foreground);
		end();
		registerForegroundCall(call, committer(commits, "B"));

		const result = await moveForegroundRow(row, "", { letters: undefined });

		assert.deepEqual(result, { kind: "error", text: "Not moved: that bash call is no longer running" });
		assert.deepEqual(commits, []);
	});

	void it("names the invocation of the child's call in the letter's target, and sends nothing when the state file shows a later call with that id", async () => {
		const targets: CheckedLetter["target"][] = [];

		const letters: MoveDeps["letters"] = async (letter) => {
			targets.push(letter.target);

			return { receipt: { verdict: "queued", text: "queued", messageId: "m-0000aaaa" } };
		};

		const stale = await moveForegroundRow(childRow(FIRST), "", { letters, readState: stateWithCall(LATER) });

		assert.deepEqual(stale, { kind: "error", text: "Not moved: that bash call is no longer running" });
		assert.equal(targets.length, 0, "nothing was sent");

		await moveForegroundRow(childRow(FIRST), "", { letters, readState: stateWithCall(FIRST) });
		assert.deepEqual(targets, [{ callId: SAME_ID_FOR_EVERY_CALL, invocation: FIRST }]);
	});

	void it("keeps the move sheet on the invocation it opened on through refreshes: a later call with its id and start closes it", () => {
		const opened = childRow(FIRST);
		const editor = sheetEditor(new FixtureTui(80, 24), rendererTheme());

		const sheet: Sheet = { kind: "move", serial: 1, job: opened, editor, sending: false };

		assert.equal(refreshSheet(sheet, [childRow(FIRST)]), undefined);
		assert.equal(refreshSheet(sheet, [childRow(LATER)]), "already ended");
		assert.equal(sheet.job.foreground?.invocation, FIRST);

		const sending: Sheet = { ...sheet, sending: true };

		assert.equal(refreshSheet(sending, [childRow(LATER)]), undefined);
		assert.equal(sending.job.foreground?.invocation, FIRST, "a move in flight keeps the row it sent");
	});
});
