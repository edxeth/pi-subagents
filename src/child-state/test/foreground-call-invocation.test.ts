import { letterSightings, planBackgroundMove } from "../../messaging/background-letter.ts";
import {
	currentRunId,
	listForegroundCalls,
	type PrepareMove,
	moveForegroundCall,
	registerForegroundCall,
	registrationsSoFar,
	setBashUnavailable,
} from "../foreground-bash-calls.ts";
import { afterEach, assert, beforeEach, describe, it } from "../../../test/support/index.ts";
import { resetRuntimeSlots } from "../../../test/support/runtime-slots.ts";

const SENT_AT = 500;

const OPERATOR = { by: "operator" as const };

const LATER_CALL = { reason: "the bash call that runs now started after the letter was sent" };

function facts(startedAt: number) {
	return { callId: "same", runId: currentRunId(), command: "make", startedAt, parentId: undefined };
}

function committer(commits: string[], name: string, loaded: () => Promise<void> = async () => {}) {
	const prepareMove: PrepareMove = async () => {
		await loaded();

		return () => {
			commits.push(name);

			return { moved: false, reason: "test commit" };
		};
	};

	return prepareMove;
}

function invocationOfOnlyCall() {
	const [only, extra] = listForegroundCalls();

	assert.ok(only && !extra);

	return only.invocation;
}

void describe("a move names one invocation of a call, which a later call with the same id and start cannot alias (review F3)", () => {
	beforeEach(() => {
		resetRuntimeSlots("foregroundBash");
		setBashUnavailable(undefined);
	});
	afterEach(() => resetRuntimeSlots("foregroundBash"));

	void it("commits nothing for the invocation of an earlier call whose id and start the running call repeats", async () => {
		const commits: string[] = [];
		const endA = registerForegroundCall(facts(SENT_AT), committer(commits, "A"));
		const shownA = invocationOfOnlyCall();

		endA();
		registerForegroundCall(facts(SENT_AT), committer(commits, "B"));
		const request = { callId: "same", runId: currentRunId(), actor: OPERATOR };

		assert.deepEqual(await moveForegroundCall({ ...request, invocation: shownA }), {
			moved: false,
			reason: "that bash call is no longer running",
		});
		assert.deepEqual(commits, []);
		await moveForegroundCall({ ...request, invocation: invocationOfOnlyCall() });
		assert.deepEqual(commits, ["B"], "the running call's own invocation reaches it");
	});

	void it("commits nothing when another call took the id while the move code loaded", async () => {
		const commits: string[] = [];
		let loaded!: () => void;
		const loading = new Promise<void>((resolve) => (loaded = resolve));

		const endA = registerForegroundCall(
			facts(SENT_AT),
			committer(commits, "A", () => loading),
		);

		const request = { callId: "same", runId: currentRunId(), invocation: invocationOfOnlyCall(), actor: OPERATOR };
		const outcome = moveForegroundCall(request);

		endA();
		registerForegroundCall(facts(SENT_AT), committer(commits, "B"));
		loaded();

		assert.deepEqual(await outcome, { moved: false, reason: "that bash call is no longer running" });
		assert.deepEqual(commits, []);
	});

	void it("moves nothing for a letter without a target when the running call started in the letter's millisecond", () => {
		const sightings = letterSightings();

		registerForegroundCall(facts(SENT_AT), committer([], "B"));
		sightings.see(["letter"]);

		assert.deepEqual(
			planBackgroundMove(true, "", { sentAt: SENT_AT }, sightings.registrationsAt("letter")),
			LATER_CALL,
		);
	});

	void it("moves nothing for a letter without a target when the call was registered after the letter was first seen, even with a clock stepped back", () => {
		const sightings = letterSightings();

		sightings.see(["letter"]);
		registerForegroundCall(facts(SENT_AT - 100), committer([], "after the letter"));

		assert.deepEqual(
			planBackgroundMove(true, "", { sentAt: SENT_AT }, sightings.registrationsAt("letter")),
			LATER_CALL,
		);
		sightings.see(["letter", "next"]);
		assert.equal(sightings.registrationsAt("letter"), registrationsSoFar() - 1, "the first sight is kept");

		const plan = planBackgroundMove(true, "", { sentAt: SENT_AT }, sightings.registrationsAt("next"));

		assert.ok("call" in plan, "a letter first seen after the call started moves it");
	});
});
