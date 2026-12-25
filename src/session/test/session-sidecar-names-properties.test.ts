import { readdirSync } from "node:fs";
import * as fc from "fast-check";
import { isInboxFileName } from "../../messaging/inbox-names.ts";
import {
	claimLetter,
	inboxPathForSession,
	listPendingLetters,
	markClaimAccepted,
	writeInterruptAck,
	writeLetter,
	writeMoveReceipt,
	writeReceipt,
} from "../../messaging/inbox.ts";
import { parseSidecarName, sessionSidecarPath } from "../session-sidecars.ts";
import { assert, createTestDir, describe, it, join } from "../../../test/support/index.ts";

const FILE_KINDS = [
	"ext",
	"inbox",
	"state",
	"worktree",
	"exit",
	"task-budget",
	"durable-wait",
	"timeout",
	"progress",
	"wait",
	"wait-end",
	"vf-attempt",
] as const;

const PIECES = ["a", "b", ".", "-", "\n", "jsonl", ".jsonl", ".inbox", ".wait", "-end", "run-usage", "0f", "-dead"];

const sessionBase = fc
	.oneof(fc.string({ minLength: 1 }), fc.string({ minLength: 1, unit: fc.constantFrom(...PIECES) }))
	.filter((base) => !base.includes("/") && !base.includes("\0"));

const sessionFile = sessionBase.map((base) => `${base}.jsonl`);

function isRandomUuid(text: string) {
	const groups = text.split("-");

	return (
		groups.length === 5 &&
		groups.map((group) => group.length).join(",") === "8,4,4,4,12" &&
		/^[0-9a-f]+$/.test(groups.join("")) &&
		(groups[2] ?? "").startsWith("4") &&
		"89ab".includes(groups[3]?.[0] ?? "x")
	);
}

const producedName = fc.oneof(
	fc.tuple(sessionFile, fc.constantFrom(...FILE_KINDS)).map(([session, kind]) => sessionSidecarPath(session, kind)),
	fc
		.tuple(sessionFile, fc.uuid({ version: 4 }))
		.map(([session, id]) => `${sessionSidecarPath(session, "run-usage")}-${id}`),
);

const nearMiss = fc.oneof(
	fc
		.tuple(producedName, fc.string({ minLength: 1, unit: fc.constantFrom(...PIECES) }))
		.map(([name, tail]) => name + tail),
	producedName.map((name) => name.slice(0, -1)),
	fc
		.tuple(producedName, fc.nat())
		.map(([name, at]) => name.slice(0, at % name.length) + name.slice((at % name.length) + 1)),
	fc.string({ unit: fc.constantFrom(...PIECES) }),
	fc.string(),
	fc.tuple(sessionFile, fc.uuid()).map(([session, id]) => `${sessionSidecarPath(session, "run-usage")}-${id}`),
	sessionFile.map((session) => `${sessionSidecarPath(session, "run-usage")}-00000000-0000-0000-0000-000000000000`),
);

void describe("side file names", () => {
	void it("reads back the session file and kind of every name the side file writers produce", () => {
		fc.assert(
			fc.property(sessionFile, fc.constantFrom(...FILE_KINDS), (session, kind) => {
				assert.deepEqual(parseSidecarName(sessionSidecarPath(session, kind)), { session, kind });
			}),
		);
		fc.assert(
			fc.property(sessionFile, fc.uuid({ version: 4 }), (session, id) => {
				assert.deepEqual(parseSidecarName(`${sessionSidecarPath(session, "run-usage")}-${id}`), {
					session,
					kind: "run-usage",
				});
			}),
		);
	});

	void it("accepts a name only when a side file writer could have produced it, so the cleanup never takes another file", () => {
		fc.assert(
			fc.property(fc.oneof(producedName, nearMiss), (name) => {
				const parsed = parseSidecarName(name);

				if (parsed === undefined) return;

				if (parsed.kind === "run-usage") {
					const prefix = `${sessionSidecarPath(parsed.session, "run-usage")}-`;
					assert.ok(name.startsWith(prefix) && isRandomUuid(name.slice(prefix.length)), JSON.stringify(name));
				} else {
					assert.equal(name, sessionSidecarPath(parsed.session, parsed.kind));
				}

				assert.ok(parsed.session.endsWith(".jsonl") && parsed.session.length > ".jsonl".length);
			}),
			{ numRuns: 2000 },
		);
	});

	void it("accepts every file name the inbox writers create, so the sweep can remove an inbox of a deleted session", () => {
		const hex = fc.string({ unit: fc.constantFrom(..."0123456789abcdef".split("")), minLength: 8, maxLength: 8 });

		fc.assert(
			fc.property(hex, fc.string(), (digits, body) => {
				const box = inboxPathForSession(join(createTestDir(), "s.jsonl"));
				const id = `m-${digits}`;
				const from = { inbox: "/p.jsonl.inbox", name: "parent", agent: "worker", cwd: "/w" };

				writeLetter(box, { id, kind: "note", body, replyTo: undefined, sentAt: Date.now(), from });
				writeLetter(box, {
					id: `m-${digits.split("").toReversed().join("")}`,
					kind: "note",
					body,
					replyTo: undefined,
					sentAt: 1,
					from,
				});
				const claimed = claimLetter(box, listPendingLetters(box)[0] ?? "");
				assert.ok(claimed);
				markClaimAccepted(claimed);
				writeReceipt(box, { id, verdict: "accepted", detail: body });
				writeMoveReceipt(box, id, { moved: false, reason: "no bash call runs" });
				writeInterruptAck(box, id, 1);

				for (const folder of ["inbox", "claimed", "receipts"] as const) {
					const path = folder === "inbox" ? box : join(box, folder);
					const files = readdirSync(path, { withFileTypes: true }).filter((entry) => entry.isFile());

					for (const entry of files) assert.ok(isInboxFileName(folder, entry.name), `${folder}/${entry.name}`);
				}
			}),
			{ numRuns: 30 },
		);
	});
});
