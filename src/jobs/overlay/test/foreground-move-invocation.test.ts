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
import { type MoveDeps, moveForegroundRow } from "../foreground-move-route.ts";
import { ownJobs } from "../jobs-source.ts";
import type { ListedJob } from "../jobs-tree.ts";
import { harness, job, KEYS, owner, settled } from "./jobs-overlay.fixture.ts";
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

const WORKER = owner("worker", 1);

function childRow(invocation: string) {
	return {
		...job(SAME_ID_FOR_EVERY_CALL, "running", SAME_MILLISECOND, WORKER),
		title: undefined,
		foreground: { callId: SAME_ID_FOR_EVERY_CALL, runId: undefined, nested: false, invocation },
	} satisfies ListedJob;
}

function listing(invocation: string) {
	return [{ owner: WORKER, jobs: [childRow(invocation)] }];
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

	void it("keeps the move sheet open while its call is listed, and closes it as already ended when a later call has its id and start", () => {
		const view = harness({ members: listing(FIRST) });

		view.press("b");
		view.state.members = listing(FIRST);
		view.advance(1000);
		assert.match(view.text(), /Move to the background/);
		view.state.members = listing(LATER);
		view.advance(1000);
		assert.doesNotMatch(view.text(), /Move to the background/);
		assert.match(view.text(), /already ended/);
		view.press(KEYS.enter);
		assert.deepEqual(view.moves, []);
	});

	void it("keeps the sheet of a move in flight when a later call takes its call's id and start, so its result still shows", async () => {
		const view = harness({ members: listing(FIRST) });

		view.press("b");
		view.text();
		view.press(KEYS.enter);
		view.state.members = listing(LATER);
		view.advance(1000);
		assert.match(view.text(), /moving…/);
		assert.deepEqual(
			view.moves.map((move) => move.job.foreground?.invocation),
			[FIRST],
		);
		view.moves[0]?.resolve({ kind: "sent", text: "Moved worker's call to the background: job j-77", jobId: "j-77" });
		await settled();
		assert.match(view.text(), /job j-77/);
	});
});
