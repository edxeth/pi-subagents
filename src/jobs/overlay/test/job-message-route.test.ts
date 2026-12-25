import * as fc from "fast-check";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createSendLedger } from "../../../messaging/message-send-ledger.ts";
import { DEFAULT_MESSAGE_RULE } from "../../../messaging/message-rules.ts";
import { type CheckedLetter, letterSender } from "../../../messaging/letter-sender-bridge.ts";
import { extensionContext } from "../../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../../test/support/extension-recorder.ts";
import { assert, createTestDir, describe, it } from "../../../../test/support/index.ts";
import { registerSubagentMessageTool } from "../../../messaging/tool/subagent-message.ts";
import {
	JOB_LETTER_LIMIT_BYTES,
	type JobLetterSend,
	operatorMessageBody,
	sendJobMessage,
} from "../job-message-route.ts";
import { multilinePlain } from "../../../text/jobs-plain-text.ts";
import type { LogEvidence } from "../jobs-source.ts";
import { jobRoute, type ListedJob } from "../jobs-tree.ts";
import { hasControlCharacters, job, NOW, owner } from "./jobs-overlay.fixture.ts";

const OLD = NOW - 5000;

const NO_LINES: LogEvidence = { kind: "empty" };

function lines(...shown: string[]) {
	return { kind: "lines", lines: shown } satisfies LogEvidence;
}

function bytes(text: string) {
	return Buffer.byteLength(text, "utf8");
}

function answering(letters: CheckedLetter[], verdict: "accepted" | "queued") {
	return async (letter: CheckedLetter) => {
		letters.push(letter);

		return { receipt: { verdict, messageId: "x", text: "" } };
	};
}

function deps(overrides: Partial<Parameters<typeof sendJobMessage>[3]> = {}) {
	return { sink: { sendMessage: () => {} }, letters: undefined, now: NOW, ...overrides };
}

function bodyOf(listed: ListedJob, note: string, evidence: LogEvidence = NO_LINES) {
	const route = jobRoute(listed);

	assert.notEqual(route.kind, "none");

	if (route.kind === "none") return "";
	const built = operatorMessageBody(route, listed, note, evidence, NOW);

	return built.kind === "body" ? built.body : `Not sent: ${built.reason}`;
}

// WARNING: what the log holds, in its shortest form: a message always says it (where the whole log is, when its lines are left out).
function logLine(listed: ListedJob, evidence: LogEvidence) {
	switch (evidence.kind) {
		case "empty":
			return "The log is empty.";
		case "no-line":
			return `No complete line in the last 64 KiB of ${listed.logPath}.`;
		case "unavailable":
			return `The log could not be read: ${evidence.reason}.`;
		default:
			return `Its log lines are left out for size; the whole log is ${listed.logPath}.`;
	}
}

// WARNING: the part no message goes without (the job's id, the operator's note, a relay's address, what the log holds), built here independently of the code under test.
function coreBytes(listed: ListedJob, note: string, evidence: LogEvidence = NO_LINES) {
	const route = jobRoute(listed);
	const safe = multilinePlain(note);
	const log = `\n\n${logLine(listed, evidence)}`;

	if (route.kind === "relay") {
		return bytes(
			`The operator asks you to pass this on with subagent_message to ${route.member.address}, about its job ${listed.id}: ${safe}${log}`,
		);
	}

	return bytes(`The operator, about job ${listed.id}: ${safe}${log}`);
}

// WARNING: the real checked sender of subagent_message into a real inbox; the receipt wait ends at once.
function checkedSender() {
	const recorder = new ExtensionRecorder();
	const root = createTestDir();
	let inboxes = 0;

	registerSubagentMessageTool(recorder.api, {
		self: "root",
		launchesChildren: true,
		reachesParent: false,
		sender: { name: "root", agent: "" },
		ownInbox: () => join(root, "root.inbox"),
		messageTo: DEFAULT_MESSAGE_RULE,
		ledger: createSendLedger(() => undefined, "root"),
		groups: [],
		resolveGroup: () => ({ refusal: "Refused: no group sends here." }),
		resolveAddress: (to) => {
			const inbox = join(root, `inbox-${inboxes++}`);

			mkdirSync(inbox, { recursive: true });

			return {
				recipient: { label: to, inbox },
				relation: "child",
				rules: {
					messageFrom: undefined,
					receiver: { self: false, root: false, agent: "worker", relations: ["children", "descendants"] },
					sender: { self: true, root: true, agent: undefined, relations: [] },
				},
				member: { id: to, name: to, agent: "worker", byName: undefined, path: undefined },
			};
		},
	});
	const send = letterSender();

	assert.ok(send);
	const letters: CheckedLetter[] = [];

	const recording = async (letter: CheckedLetter, signal: AbortSignal | undefined) => {
		letters.push(letter);
		const aborted = new AbortController();

		aborted.abort();

		return send(extensionContext(), letter, signal ?? aborted.signal);
	};

	return { letters, send: recording };
}

void describe("a message about a job", () => {
	void it("goes to this session for an own job, to the child for its job, and through the direct child for a deeper member's job", async () => {
		const sent: unknown[][] = [];
		const letters: CheckedLetter[] = [];
		const sink = { sendMessage: (...message: unknown[]) => sent.push(message) };
		const own = job("j-0001", "running", OLD);
		const child = job("j-0002", "running", OLD, owner("api-builder", 1));
		const deep = job("j-0003", "running", OLD, owner("seed-worker", 2, "api-builder"));

		assert.deepEqual(await sendJobMessage(own, "why 500?", lines("a"), deps({ sink })), {
			kind: "sent",
			text: "Sent to this session",
		});
		assert.deepEqual(
			await sendJobMessage(child, "stuck?", NO_LINES, deps({ letters: answering(letters, "accepted") })),
			{
				kind: "sent",
				text: "Sent to api-builder",
			},
		);
		assert.deepEqual(await sendJobMessage(deep, "slow", NO_LINES, deps({ letters: answering(letters, "queued") })), {
			kind: "queued",
			text: "Queued for api-builder",
		});

		assert.equal(sent.length, 1);
		assert.deepEqual(sent[0]?.[1], { deliverAs: "steer", triggerTurn: true });
		assert.deepEqual(
			letters.map((letter) => [letter.to, letter.kind]),
			[
				["m-api-builder", "request"],
				["m-api-builder", "request"],
			],
		);
	});

	void it("names the relayed message's final member by its tree path, which subagent_message takes, with its name as a label and no member id", () => {
		const deep = job("j-0003", "running", OLD, owner("seed-worker", 2, "api-builder"));
		const body = bodyOf(deep, "slow");

		assert.match(
			body,
			/^The operator asks you to pass this on with subagent_message to root\/api-builder\/seed-worker \(seed-worker\), about its job j-0003/,
		);
		assert.doesNotMatch(body, /m-seed-worker/);
	});

	void it("has no route for a stale member's job or a relay whose first hop has ended, and refuses it with the reason", async () => {
		const stale = job(
			"j-0004",
			"running",
			OLD,
			owner("api-builder", 1, "api-builder", { lastKnown: "process 12 ended without recording its exit" }),
		);

		const orphan = job("j-0005", "running", OLD, owner("survivor", 2, "ended-parent", { viaRunning: false }));

		assert.equal(jobRoute(stale).kind, "none");
		assert.deepEqual(await sendJobMessage(orphan, "hi", NO_LINES, deps({ letters: answering([], "accepted") })), {
			kind: "error",
			text: "Not sent: ended-parent has ended, so no member on the branch can pass it to survivor",
		});
	});

	void it("fits a chatty log into the 2 KiB letter: the note and identity whole, the oldest lines dropped with a marker naming the log path", async () => {
		const letters: CheckedLetter[] = [];
		const child = { ...job("j-0002", "running", OLD, owner("api-builder", 1)), command: "x".repeat(1900) };
		const shown = Array.from({ length: 20 }, (_, index) => `${String(index).padStart(2, "0")} ${"y".repeat(96)}`);

		const result = await sendJobMessage(child, "?", lines(...shown), deps({ letters: answering(letters, "accepted") }));
		const body = letters[0]?.body ?? "";

		assert.equal(result.kind, "sent");
		assert.ok(bytes(body) <= JOB_LETTER_LIMIT_BYTES, `${bytes(body)} bytes`);
		assert.match(body, /^The operator, about job j-0002 "Job j-0002" \(running 5s\): \?\n/);
		assert.match(body, /earlier left out for size; the whole log is \/logs\/j-0002\.log\):\n/);
		assert.match(body, /19 y+$/, "the newest line stays");
	});

	void it("tells an empty log, an unreadable one and one with no complete line in its last 64 KiB apart, as the exit message does", () => {
		const own = job("j-0001", "running", OLD);

		assert.match(bodyOf(own, "?", { kind: "empty" }), /\nThe log is empty\.$/);
		assert.match(
			bodyOf(own, "?", { kind: "unavailable", reason: "EACCES: permission denied" }),
			/\nThe log could not be read: EACCES: permission denied\.$/,
		);
		assert.match(
			bodyOf(own, "?", { kind: "no-line" }),
			/\nNo complete line in the last 64 KiB of \/logs\/j-0001\.log\.$/,
		);
	});

	void it("clips a failed job's long error instead of charging it to the note: a short note goes, a note that fits beside the id goes whole", async () => {
		const failed = { ...job("j-0002", "failed", OLD, owner("api-builder", 1)), error: "E".repeat(3000) };
		const { letters, send } = checkedSender();
		const short = await sendJobMessage(failed, "?", NO_LINES, deps({ letters: send }));

		assert.notEqual(short.kind, "error", short.text);
		assert.match(letters[0]?.body ?? "", /^The operator, about job j-0002 "Job j-0002" \(failed: E+…\): \?/);
		const room = JOB_LETTER_LIMIT_BYTES - coreBytes(failed, "");
		const whole = await sendJobMessage(failed, "n".repeat(room), NO_LINES, deps({ letters: send }));

		assert.notEqual(whole.kind, "error", whole.text);
		assert.equal(bytes(letters[1]?.body ?? ""), JOB_LETTER_LIMIT_BYTES);
		assert.ok(letters[1]?.body.endsWith(`: ${"n".repeat(room)}\n\nThe log is empty.`));
	});

	void it("always says where the whole log is when its lines are left out: a note that would push that out is refused, for this session, a child and a relay", () => {
		const shown = Array.from({ length: 20 }, (_, index) => `line ${index} ${"z".repeat(40)}`);

		for (const listed of [
			job("j-0001", "running", OLD),
			job("j-0002", "running", OLD, owner("api-builder", 1)),
			job("j-0003", "running", OLD, owner("seed-worker", 2, "api-builder")),
		]) {
			const most = JOB_LETTER_LIMIT_BYTES - coreBytes(listed, "", lines(...shown));

			for (const size of [most, most - 1, most - 40, most - 120]) {
				const body = bodyOf(listed, "n".repeat(size), lines(...shown));

				assert.ok(bytes(body) <= JOB_LETTER_LIMIT_BYTES, `${listed.id}, note ${size}: ${bytes(body)} bytes`);
				assert.ok(
					body.includes(`the whole log is ${listed.logPath}`),
					`${listed.id}, note ${size}: ${body.slice(-160)}`,
				);
			}

			assert.equal(
				bodyOf(listed, "n".repeat(most + 1), lines(...shown)),
				"Not sent: shorten the message by 1 byte to fit the 2 KiB limit",
			);
		}
	});

	void it("stays within 2048 bytes at every note size up to the limit, and the checked sender takes the body of exactly 2048 bytes, for this session, a child and a relay", async () => {
		const shown = Array.from({ length: 20 }, (_, index) => `line ${index} ${"z".repeat(40)}`);

		const routes = [
			job("j-0001", "running", OLD),
			job("j-0002", "running", OLD, owner("api-builder", 1)),
			job("j-0003", "running", OLD, owner("seed-worker", 2, "api-builder")),
		];

		for (const listed of routes) {
			const most = JOB_LETTER_LIMIT_BYTES - coreBytes(listed, "", lines(...shown));

			for (let size = most - 700; size <= most; size++) {
				const body = bodyOf(listed, "n".repeat(size), lines(...shown));

				assert.ok(bytes(body) <= JOB_LETTER_LIMIT_BYTES, `${listed.id}, note ${size}: ${bytes(body)} bytes`);
			}

			const over = bodyOf(listed, "n".repeat(most + 1), lines(...shown));

			assert.equal(over, "Not sent: shorten the message by 1 byte to fit the 2 KiB limit");
			const sent: string[] = [];
			const { letters, send } = checkedSender();

			for (const size of [most, most - 1, most - 60]) {
				// oxlint-disable-next-line no-await-in-loop -- one send at a time, each to its own inbox
				const result = await sendJobMessage(
					listed,
					"n".repeat(size),
					lines(...shown),
					deps({
						letters: send,
						sink: { sendMessage: ({ content }: { content: unknown }) => sent.push(String(content)) },
					}),
				);

				assert.notEqual(result.kind, "error", `${listed.id}, note ${size}: ${result.text}`);
			}

			const bodies = listed.owner.kind === "own" ? sent : letters.map((letter) => letter.body);

			assert.equal(bytes(bodies[0] ?? ""), JOB_LETTER_LIMIT_BYTES, `${listed.id}: the largest note fills the letter`);
			assert.ok(bodies.every((body) => bytes(body) <= JOB_LETTER_LIMIT_BYTES));
		}
	});

	void it("builds an own job's message to the same budget", async () => {
		const sent: string[] = [];
		const own = { ...job("j-0001", "running", OLD), command: "z".repeat(5000) };

		await sendJobMessage(
			own,
			"why?",
			lines(...Array<string>(20).fill("w".repeat(200))),
			deps({ sink: { sendMessage: ({ content }: { content: unknown }) => sent.push(String(content)) } }),
		);

		assert.ok(bytes(sent[0] ?? "") <= JOB_LETTER_LIMIT_BYTES);
	});

	void it("refuses only a note that cannot fit beside the job's id, and says how much to cut", async () => {
		const child = job("j-0002", "running", OLD, owner("api-builder", 1));
		const note = "n".repeat(2100);
		const result = await sendJobMessage(child, note, NO_LINES, deps({ letters: answering([], "accepted") }));

		assert.deepEqual(result, {
			kind: "error",
			text: `Not sent: shorten the message by ${coreBytes(child, note) - JOB_LETTER_LIMIT_BYTES} bytes to fit the 2 KiB limit`,
		});
	});

	void it("keeps the operator's words, fits the limit, and marks left-out lines with the log path for any note, title, error, command and log (property)", () => {
		fc.assert(
			fc.property(
				fc.string({ maxLength: 2500, unit: "binary" }),
				fc.string({ maxLength: 80 }),
				fc.string({ maxLength: 3000, unit: "binary" }),
				fc.string({ maxLength: 4000, unit: "binary" }),
				fc.array(fc.string({ maxLength: 300, unit: "binary" }), { maxLength: 20 }),
				fc.constantFrom("own", "child", "relay"),
				(note, title, error, command, shown, where) => {
					const at =
						where === "own"
							? undefined
							: where === "child"
								? owner("api-builder", 1)
								: owner("seed-worker", 2, "api-builder");

					const listed = { ...job("j-0002", "failed", OLD, at), title, error, command };
					const evidence: LogEvidence = shown.length === 0 ? NO_LINES : lines(...shown);
					const route = jobRoute(listed);

					assert.notEqual(route.kind, "none");

					if (route.kind === "none") return;
					const built = operatorMessageBody(route, listed, note, evidence, NOW);
					const core = coreBytes(listed, note, evidence);

					if (built.kind === "refused") {
						assert.ok(core > JOB_LETTER_LIMIT_BYTES, `refused with a core of ${core} bytes`);
						assert.equal(
							built.reason,
							`shorten the message by ${core - JOB_LETTER_LIMIT_BYTES} ${core - JOB_LETTER_LIMIT_BYTES === 1 ? "byte" : "bytes"} to fit the 2 KiB limit`,
						);

						return;
					}

					assert.ok(core <= JOB_LETTER_LIMIT_BYTES);
					assert.ok(bytes(built.body) <= JOB_LETTER_LIMIT_BYTES);
					assert.ok(built.body.includes(multilinePlain(note)), "the note is whole");
					assert.ok(built.body.includes("j-0002"));
					assert.equal(hasControlCharacters(built.body), false);
					const kept = /\nIts last (\d+) lines?/.exec(built.body);

					if (shown.length > 0 && (kept?.[1] === undefined || Number(kept[1]) < shown.length)) {
						assert.match(built.body, /left out for size; the whole log is \/logs\/j-0002\.log/);
					}
				},
			),
		);
	});

	void it("returns a send failure instead of throwing for a date out of range, a failing sink and a failing sender", async () => {
		const odd = { ...job("j-0001", "exited", 9e15), endedAt: Number.MAX_VALUE };
		const own = await sendJobMessage(odd, "hi", NO_LINES, deps({ sink: { sendMessage: () => {} } }));

		assert.equal(own.kind, "sent");

		const sinkDown = await sendJobMessage(
			job("j-0001", "running", OLD),
			"hi",
			NO_LINES,
			deps({
				sink: {
					sendMessage: () => {
						throw new Error("the session is gone");
					},
				},
			}),
		);

		assert.deepEqual(sinkDown, { kind: "error", text: "Not sent: the session is gone" });

		const senderDown = await sendJobMessage(
			job("j-0002", "running", OLD, owner("api-builder", 1)),
			"hi",
			NO_LINES,
			deps({
				letters: async () => {
					throw new Error("Refused: api-builder has 8 unread messages from you.");
				},
			}),
		);

		assert.deepEqual(senderDown, { kind: "error", text: "Not sent: api-builder has 8 unread messages from you." });
	});

	void it("refuses with the subagent_message sender checks through the published sender and keeps the reason", async () => {
		const recorder = new ExtensionRecorder();

		registerSubagentMessageTool(recorder.api, {
			self: "root",
			launchesChildren: true,
			reachesParent: false,
			sender: { name: "root", agent: "" },
			ownInbox: () => "/tmp/root.inbox",
			messageTo: DEFAULT_MESSAGE_RULE,
			ledger: createSendLedger(() => undefined, "root"),
			groups: [],
			resolveGroup: () => ({ refusal: "Refused: no group sends here." }),
			resolveAddress: () => ({ refusal: "Refused: api-builder is not running." }),
		});
		const child = job("j-0002", "running", OLD, owner("api-builder", 1));
		const send = letterSender();

		assert.ok(send);

		const letters: JobLetterSend = (letter, signal) => send(extensionContext(), letter, signal);

		assert.deepEqual(await sendJobMessage(child, "stuck?", NO_LINES, deps({ letters })), {
			kind: "error",
			text: "Not sent: api-builder is not running.",
		});
	});
});
