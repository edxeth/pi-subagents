import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { initializeSpawnWidthForSession } from "../../child-run/spawn-width.ts";
import { assert, describe, it, waitUntil } from "../../../test/support/index.ts";
import { createDeferred } from "../../../test/support/fixture-kit.ts";
import { isolateGitForSuite } from "../../../test/support/git-repository.ts";
import {
	boardPathOf,
	contextMessages,
	messagesOfType,
	RESTART,
	startSwarm,
	stateEntries,
	swarmSession,
	WAIT_MS,
	writeBoardRows,
} from "./swarm-session.fixture.ts";
import { resetRuntimeSlots } from "../../../test/support/runtime-slots.ts";

isolateGitForSuite();

const CONTINUE = "pi-subagents:swarm-continue";

const STALE = "pi-subagents:swarm-continue-stale";

const STOP_TYPE = "pi-subagents:swarm-stop";

interface SeenRequest {
	role: string;
	customType: string | undefined;
}

function requestLog() {
	const requests: SeenRequest[][] = [];

	const observer: ExtensionFactory = (pi) => {
		pi.on("context", (event) => {
			requests.push(
				event.messages.map((message) => ({
					role: message.role,
					customType: message.role === "custom" ? message.customType : undefined,
				})),
			);
		});
	};

	const endedOnAnswer = () => requests.some((messages) => messages.at(-1)?.role === "assistant");

	const lastAsk = () => {
		const messages = requests.at(-1) ?? [];
		const index = messages.findLastIndex((message) => message.customType === CONTINUE);

		return index === -1 ? "none" : messages[index + 1]?.customType === STALE ? "noted" : "plain";
	};

	return { requests, observer, endedOnAnswer, lastAsk };
}

void describe("keeping the lead at work until the board is finished", () => {
	void it("asks the lead once to go on when its run ends with open rows and no child runs, without calling a child lost", async (t) => {
		const h = await swarmSession(t);
		await startSwarm(h);
		const boardFile = boardPathOf(h);
		writeBoardRows(boardFile, ["done", "todo", "running"]);

		await h.session.prompt("Report");
		await h.settle(3);

		const asks = messagesOfType(h, CONTINUE);
		assert.equal(asks.length, 1, "one continuation for this board state");
		assert.match(asks[0]?.text ?? "", /is not finished: 1 todo, 1 running\./);
		assert.match(
			asks[0]?.text ?? "",
			/check that a running row's child ended before you resume it with subagent_resume or relaunch it\./,
		);
		assert.doesNotMatch(asks[0]?.text ?? "", /lost/);
		assert.equal(h.receiver.replies, 3, "the continuation was one more model request, then the run ended");
		assert.equal(h.notices.filter((notice) => notice.includes("Pi already asked it to go on")).length, 1);

		await h.session.prompt("Report again");
		await h.settle(4);
		assert.equal(messagesOfType(h, CONTINUE).length, 1, "an unchanged board gets no second continuation");
		assert.equal(
			h.notices.filter((notice) => notice.includes("Pi already asked it to go on")).length,
			1,
			"and one warning",
		);

		writeBoardRows(boardFile, ["done", "done", "todo"]);
		await h.session.prompt("Report once more");
		await h.settle(6);
		const changed = messagesOfType(h, CONTINUE);
		assert.equal(changed.length, 2, "a board whose row states changed gets a new continuation");
		assert.doesNotMatch(changed[1]?.text ?? "", /child ended/);
	});

	void it("asks once per board state even when the lead moves rows back and forth between states", async (t) => {
		const h = await swarmSession(t);
		await startSwarm(h);
		const boardFile = boardPathOf(h);

		for (const [index, state] of ["todo", "failed", "todo", "failed"].entries()) {
			writeBoardRows(boardFile, [state]);
			// oxlint-disable-next-line no-await-in-loop -- each board state is checked after its own run
			await h.session.prompt(`Report ${index}`);
			// oxlint-disable-next-line no-await-in-loop -- each board state is checked after its own run
			await h.settle(1 + index + 1 + Math.min(index + 1, 2));
		}

		assert.equal(messagesOfType(h, CONTINUE).length, 2, "todo and failed were each asked about once");
		assert.equal(h.receiver.replies, 7);
	});

	void it("asks again for a board recreated at the same path by a new swarm", async (t) => {
		const h = await swarmSession(t);
		await startSwarm(h);
		const boardFile = boardPathOf(h);
		writeBoardRows(boardFile, ["todo"]);
		await h.session.prompt("Report");
		await h.settle(3);
		rmSync(join(boardFile, "..", ".."), { recursive: true });

		await h.session.prompt("/swarm Second round");
		await h.settle(4);
		assert.equal(
			messagesOfType(h, RESTART)[0]?.text.includes(boardFile),
			true,
			"the new swarm got the same board path",
		);
		writeBoardRows(boardFile, ["todo"]);
		await h.session.prompt("Report");
		await h.settle(6);

		assert.equal(messagesOfType(h, CONTINUE).length, 2);
	});

	void it("does not ask while a child runs, nor for an empty, unreadable or finished board, nor while the spawn width is invalid", async (t) => {
		const h = await swarmSession(t);
		await startSwarm(h);
		const boardFile = boardPathOf(h);

		const boards = [
			() => {
				writeBoardRows(boardFile, ["todo"]);
				h.control.running = 1;
			},
			() => {
				h.control.running = 0;
				initializeSpawnWidthForSession({ PI_SUBAGENT_MAX_SPAWN_WIDTH: "0" });
			},
			() => {
				resetRuntimeSlots("spawnWidth");
				writeBoardRows(boardFile, []);
			},
			() => writeFileSync(boardFile, "# Swarm board\nThe lead rewrote this as prose.\n"),
			() => writeBoardRows(boardFile, ["done", "dropped"]),
		];

		t.after(() => resetRuntimeSlots("spawnWidth"));

		for (const [index, writeBoard] of boards.entries()) {
			writeBoard();
			// oxlint-disable-next-line no-await-in-loop -- each board is checked after its own run
			await h.session.prompt(`Report ${index}`);
			// oxlint-disable-next-line no-await-in-loop -- each board is checked after its own run
			await h.settle(index + 2);
		}

		assert.deepEqual(messagesOfType(h, CONTINUE), []);
		assert.equal(h.receiver.replies, 6, "no extra model request after any of these runs");
		assert.deepEqual(stateEntries(h).at(-1), { version: 1, active: false }, "the finished board ended the swarm");
	});

	void it("neither asks nor warns while the lead's own background job runs, and asks once it has ended", async (t) => {
		const h = await swarmSession(t);
		await startSwarm(h);
		writeBoardRows(boardPathOf(h), ["done", "todo"]);
		h.control.jobs = 1;

		await h.session.prompt("Wait for the tests");
		await h.settle(2);
		await h.session.prompt("Still waiting");
		await h.settle(3);

		assert.deepEqual(messagesOfType(h, CONTINUE), []);
		assert.equal(h.notices.filter((notice) => notice.includes("Pi already asked it to go on")).length, 0);

		h.control.jobs = 0;
		await h.session.prompt("The job ended");
		await h.settle(5);
		assert.equal(messagesOfType(h, CONTINUE).length, 1, "the ended job lets Pi ask the lead to go on");
	});

	void it("waits for children started before a restart, tells the user once, and asks when none runs any more", async (t) => {
		const h = await swarmSession(t);
		await startSwarm(h);
		writeBoardRows(boardPathOf(h), ["running"]);
		h.control.earlier = 2;

		await h.session.prompt("Report");
		await h.settle(2);
		await h.session.prompt("Report again");
		await h.settle(3);
		assert.deepEqual(messagesOfType(h, CONTINUE), []);
		assert.equal(
			h.notices.filter((notice) =>
				notice.startsWith("2 subagent(s) of this session that this Pi process did not start still run"),
			).length,
			1,
		);

		h.control.earlier = 0;
		await h.session.prompt("Report once more");
		await h.settle(5);
		assert.equal(messagesOfType(h, CONTINUE).length, 1);
	});

	void it("does not ask after a run stopped with Escape, even from a later settle handler, and keeps the ask for the next run", async (t) => {
		let abortAtSettle = false;

		const lateEscape: ExtensionFactory = (pi) => {
			pi.on("agent_before_settle", (_event, ctx) => {
				if (!abortAtSettle) return;
				abortAtSettle = false;
				ctx.abort();
			});
		};

		const h = await swarmSession(t, { afterSwarm: [lateEscape] });
		await startSwarm(h);
		writeBoardRows(boardPathOf(h), ["todo"]);
		abortAtSettle = true;

		await h.session.prompt("Report");
		await h.session.waitForIdle();
		assert.deepEqual(messagesOfType(h, CONTINUE), [], "no continuation after Escape");

		await h.session.prompt("Go on");
		await h.settle(4);
		assert.equal(messagesOfType(h, CONTINUE).length, 1, "the Escape spent no ask");
	});

	void it("does not ask after a run that ended with a provider error, and keeps the ask for the next run", async (t) => {
		const h = await swarmSession(t);
		await startSwarm(h);
		writeBoardRows(boardPathOf(h), ["todo"]);
		h.receiver.failNextReply("provider down");

		await h.session.prompt("Report");
		await h.session.waitForIdle();
		assert.equal(h.receiver.replies, 2);
		assert.deepEqual(messagesOfType(h, CONTINUE), [], "no continuation after the error");

		await h.session.prompt("Go on");
		await h.settle(4);
		assert.equal(messagesOfType(h, CONTINUE).length, 1, "the error spent no ask");
	});

	void it("asks only after the lead read a child's report, whether it came with the request or was queued as the run ended", async (t) => {
		let arm: "turn" | "settle" | undefined;

		const childReport: ExtensionFactory = (pi) => {
			const send = () =>
				pi.sendMessage(
					{ customType: "child-report", content: "Sub-agent piece-2 completed.", display: true },
					{ triggerTurn: true, deliverAs: "steer" },
				);

			pi.on("turn_start", () => {
				if (arm !== "turn") return;
				arm = undefined;
				send();
			});
			pi.on("agent_before_settle", () => {
				if (arm !== "settle") return;
				arm = undefined;
				send();
			});
		};

		for (const when of ["turn", "settle"] as const) {
			// oxlint-disable-next-line no-await-in-loop -- one session per delivery path
			const h = await swarmSession(t, { before: [childReport] });
			// oxlint-disable-next-line no-await-in-loop -- one session per delivery path
			await startSwarm(h);
			writeBoardRows(boardPathOf(h), ["done", "running"]);
			arm = when;

			// oxlint-disable-next-line no-await-in-loop -- one session per delivery path
			await h.session.prompt("Report");
			// oxlint-disable-next-line no-await-in-loop -- one session per delivery path
			await waitUntil(
				() => messagesOfType(h, CONTINUE).length === 1 && h.session.isIdle,
				`a continuation (${when})`,
				WAIT_MS,
			);

			const order = contextMessages(h).flatMap((message) =>
				message.customType === "child-report" || message.customType === CONTINUE ? [message.customType] : [],
			);

			assert.deepEqual(order, ["child-report", CONTINUE], `report ${when}: Pi asks after the lead has read it`);
		}
	});

	void it("follows a continuation that went stale before its run, because a report finished the board, with a note, and never ends a request on an answer", async (t) => {
		let arm = false;
		let finishBoard: (() => void) | undefined;
		const request = requestLog();

		const lateReport: ExtensionFactory = (pi) => {
			pi.on("agent_settled", () => {
				if (!arm) return;
				arm = false;
				pi.sendMessage(
					{ customType: "child-report", content: "Sub-agent piece-1 completed.", display: true },
					{ triggerTurn: true, deliverAs: "steer" },
				);
			});
			pi.on("context", (event) => {
				if (event.messages.at(-1)?.role === "custom" && finishBoard) {
					finishBoard();
					finishBoard = undefined;
				}
			});
		};

		const h = await swarmSession(t, { before: [lateReport], afterSwarm: [request.observer] });
		await startSwarm(h);
		const boardFile = boardPathOf(h);
		writeBoardRows(boardFile, ["running"]);
		finishBoard = () => writeBoardRows(boardFile, ["done"]);
		arm = true;

		await h.session.prompt("Report");
		await waitUntil(() => messagesOfType(h, CONTINUE).length === 1 && h.session.isIdle, "the continuation", WAIT_MS);
		await h.session.waitForIdle();
		await h.session.prompt("Anything else?");

		assert.deepEqual(stateEntries(h).at(-1), { version: 1, active: false }, "the report finished the swarm");
		assert.equal(
			request.lastAsk(),
			"noted",
			"a later request still carries the note right after the stale continuation",
		);
		assert.equal(request.endedOnAnswer(), false);
	});

	void it("follows a continuation queued before a /swarm stop with a note in its run", async (t) => {
		const request = requestLog();
		let pause: ReturnType<typeof createDeferred<void>> | undefined;
		const paused = createDeferred<void>();

		const pauseBeforeSwarm: ExtensionFactory = (pi) => {
			pi.on("agent_settled", async () => {
				const held = pause;
				pause = undefined;

				if (!held) return;
				paused.resolve();
				await held.promise;
			});
		};

		const h = await swarmSession(t, { before: [pauseBeforeSwarm], afterSwarm: [request.observer] });
		await startSwarm(h);
		writeBoardRows(boardPathOf(h), ["todo"]);
		const release = createDeferred<void>();
		pause = release;

		const reporting = h.session.prompt("Report");
		await paused.promise;
		await h.session.prompt("/swarm stop");
		release.resolve();
		await reporting;
		await waitUntil(() => request.lastAsk() !== "none" && h.session.isIdle, "the continuation's run", WAIT_MS);
		await h.session.waitForIdle();

		assert.deepEqual(stateEntries(h).at(-1), { version: 1, active: false });
		assert.equal(request.lastAsk(), "noted", "the first request that carries the continuation has the note");

		await h.session.prompt("Anything else?");

		const askedAfterStop =
			contextMessages(h).findLastIndex((message) => message.customType === CONTINUE) >
			contextMessages(h).findLastIndex((message) => message.customType === STOP_TYPE);

		assert.ok(askedAfterStop, "the lead reads the queued continuation after the stop");
		assert.equal(request.lastAsk(), "noted", "a later request still carries the note");
		assert.equal(request.endedOnAnswer(), false);
	});

	void it("asks once for a board state even when another run queued in the same settle ends on that state first", async (t) => {
		let arm = false;

		const lateReport: ExtensionFactory = (pi) => {
			pi.on("agent_settled", () => {
				if (!arm) return;
				arm = false;
				pi.sendMessage(
					{ customType: "child-report", content: "Sub-agent piece-1 completed.", display: true },
					{ triggerTurn: true, deliverAs: "steer" },
				);
			});
		};

		const h = await swarmSession(t, { before: [lateReport] });
		await startSwarm(h);
		writeBoardRows(boardPathOf(h), ["running", "todo"]);
		arm = true;

		await h.session.prompt("Report");
		await waitUntil(() => h.session.isIdle && messagesOfType(h, CONTINUE).length >= 1, "a continuation", WAIT_MS);
		await h.session.waitForIdle();
		await h.session.prompt("Report again");
		await h.session.waitForIdle();

		assert.equal(messagesOfType(h, CONTINUE).length, 1);
	});

	void it("asks nothing when a /tree move replaced the swarm while Pi read the process table", async (t) => {
		const h = await swarmSession(t);
		await startSwarm(h);
		const firstBoard = boardPathOf(h);
		writeBoardRows(firstBoard, ["todo"]);
		const firstLeaf = h.session.sessionManager.getLeafId();
		assert.ok(firstLeaf);
		await h.session.prompt("/swarm stop");
		await h.settle(2);
		await h.session.prompt("/swarm Another");
		await h.settle(3);
		const secondBoard = messagesOfType(h, RESTART)[0]?.text.match(/the board is (\S+\/board\.md),/)?.[1];
		assert.ok(secondBoard && secondBoard !== firstBoard);
		writeBoardRows(secondBoard, ["todo"]);

		const answer = createDeferred<number>();
		const reading = createDeferred<void>();

		h.control.earlierAnswer = () => {
			reading.resolve();

			return answer.promise;
		};

		const reporting = h.session.prompt("Report on the second board");
		await reading.promise;
		await h.session.navigateTree(firstLeaf);
		answer.resolve(0);
		await reporting;
		await h.session.waitForIdle();

		assert.deepEqual(messagesOfType(h, CONTINUE), []);
	});

	void it("does not ask again for the same board state after a crash and restart, and asks once the state changes", async (t) => {
		const first = await swarmSession(t);
		await startSwarm(first);
		const boardFile = boardPathOf(first);
		writeBoardRows(boardFile, ["running"]);
		await first.session.prompt("Report");
		await first.settle(3);
		assert.equal(messagesOfType(first, CONTINUE).length, 1);
		await first.receiver.crash();

		const resumed = await swarmSession(t, { dir: first.receiver.dir });
		await resumed.session.prompt("Go on with the swarm.");
		await resumed.settle(1);
		assert.equal(messagesOfType(resumed, CONTINUE).length, 1, "the stored continuation survived the crash and counts");
		assert.equal(resumed.receiver.replies, 1);

		writeBoardRows(boardFile, ["done", "todo"]);
		await resumed.session.prompt("Go on.");
		await resumed.settle(3);
		assert.equal(messagesOfType(resumed, CONTINUE).length, 2);
	});
});
