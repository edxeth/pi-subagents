import { lutimesSync, mkdirSync, renameSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { getSubagentExitSidecarPath } from "../exit-sidecar.ts";
import { inboxPathForSession, takeReceipt, writeReceipt } from "../../messaging/inbox.ts";
import { writeRunOpenMarker } from "../../child-run/run-open-marker.ts";
import { newRunUsageFile } from "../run-usage.ts";
import { ORPHAN_SIDECAR_MIN_AGE_MS, removeOrphanSidecars, sweepOrphanSidecars } from "../orphan-sidecar-sweep.ts";
import { assert, createTestDir, describe, it } from "../../../test/support/index.ts";

const NOW = Date.now();

const OLD = ORPHAN_SIDECAR_MIN_AGE_MS + 60_000;

const RECEIPT_ID = "m-0000000a";

function age(path: string, ms: number) {
	const when = new Date(NOW - ms);
	utimesSync(path, when, when);
}

function file(path: string, ageMs: number, content = "x\n") {
	writeFileSync(path, content);
	age(path, ageMs);

	return path;
}

function inbox(sessionFile: string, ageMs: number) {
	const path = inboxPathForSession(sessionFile);

	for (const folder of ["claimed", "receipts"]) {
		mkdirSync(join(path, folder), { recursive: true });
		age(join(path, folder), ageMs);
	}

	age(path, ageMs);

	return path;
}

function oldReceipt(box: string) {
	writeReceipt(box, { id: RECEIPT_ID, verdict: "accepted", detail: "old" });
	age(join(box, "receipts", `${RECEIPT_ID}.json`), OLD);
	age(join(box, "receipts"), OLD);
	age(box, OLD);
}

async function names(folder: string) {
	return (await readdir(folder)).toSorted();
}

void describe("orphan side files of session files", () => {
	void it("removes the day-old side files and inbox of a session whose file is gone, and nothing else", async () => {
		const folder = createTestDir();
		const gone = join(folder, "gone.jsonl");
		const alive = file(join(folder, "alive.jsonl"), OLD);

		file(getSubagentExitSidecarPath(gone), OLD);
		file(`${gone}.ext`, OLD);
		const usage = file(newRunUsageFile(gone), OLD);
		oldReceipt(inbox(gone, OLD));
		file(getSubagentExitSidecarPath(alive), OLD);
		inbox(alive, OLD);
		file(join(folder, "other.jsonl.lock"), OLD);
		file(join(folder, "notes.txt"), OLD);

		const removed = await removeOrphanSidecars(folder, { now: NOW });

		assert.deepEqual(
			removed.map((path) => basename(path)).toSorted(),
			["gone.jsonl.exit", "gone.jsonl.ext", "gone.jsonl.inbox", basename(usage)].toSorted(),
		);
		assert.deepEqual(await names(folder), [
			"alive.jsonl",
			"alive.jsonl.exit",
			"alive.jsonl.inbox",
			"notes.txt",
			"other.jsonl.lock",
		]);
	});

	void it("keeps a session's side files while any of them changed within a day, since Pi writes a session file only after its first message", async () => {
		const folder = createTestDir();
		const starting = join(folder, "starting.jsonl");
		const busy = join(folder, "busy.jsonl");

		file(`${starting}.ext`, ORPHAN_SIDECAR_MIN_AGE_MS - 60_000);
		file(`${busy}.ext`, OLD);
		file(`${busy}.state`, 60_000);

		assert.deepEqual(await removeOrphanSidecars(folder, { now: NOW }), []);
		assert.deepEqual(await names(folder), ["busy.jsonl.ext", "busy.jsonl.state", "starting.jsonl.ext"]);
	});

	void it("keeps an old inbox that just got a receipt, since a new file does not change the inbox's own date", async () => {
		const folder = createTestDir();
		const box = inbox(join(folder, "gone.jsonl"), OLD);

		writeReceipt(box, { id: RECEIPT_ID, verdict: "accepted", detail: "now" });
		age(box, OLD);

		assert.deepEqual(await removeOrphanSidecars(folder, { now: NOW }), []);
	});

	void it("keeps the side files of a session whose run-open marker names a live process, and removes a dead one's", async () => {
		const folder = createTestDir();
		const live = join(folder, "live.jsonl");
		const dead = join(folder, "dead.jsonl");

		writeRunOpenMarker(live);
		age(`${live}.durable-wait`, OLD);
		file(`${live}.ext`, OLD);
		file(`${dead}.durable-wait`, OLD, "999999999");

		assert.deepEqual(
			(await removeOrphanSidecars(folder, { now: NOW })).map((path) => basename(path)),
			["dead.jsonl.durable-wait"],
		);
		assert.deepEqual(await names(folder), ["live.jsonl.durable-wait", "live.jsonl.ext"]);
	});

	void it("keeps entries pi-subagents would not write: near-miss names, a folder for a file kind, a session transcript, an inbox with other content", async () => {
		const folder = createTestDir();

		file(join(folder, "log.jsonl.ext-dead"), OLD);
		file(join(folder, "log.jsonl.run-usage-00000000-0000-0000-0000-000000000000"), OLD);
		mkdirSync(join(folder, "album.jsonl.wait"));
		file(join(folder, "album.jsonl.wait", "photo"), OLD);
		age(join(folder, "album.jsonl.wait"), OLD);
		file(join(folder, "named.jsonl.state"), OLD, `${JSON.stringify({ version: 3, id: "s", type: "session" })}\n`);
		const odd = inbox(join(folder, "odd.jsonl"), OLD);
		mkdirSync(join(odd, "photos"));
		age(join(odd, "photos"), OLD);
		age(odd, OLD);
		const archived = inbox(join(folder, "archived.jsonl"), OLD);
		file(join(archived, "archive.jsonl"), OLD, `${JSON.stringify({ type: "session", version: 3, id: "a" })}\n`);
		age(archived, OLD);

		assert.deepEqual(await removeOrphanSidecars(folder, { now: NOW }), []);
	});

	void it("keeps an inbox holding a name that is not valid UTF-8, since it decodes to another path", async (t) => {
		if (process.platform !== "linux") {
			t.skip("only Linux allows such a name");

			return;
		}

		const folder = createTestDir();
		const box = inbox(join(folder, "gone.jsonl"), OLD);
		const raw = Buffer.concat([Buffer.from(join(box, "claimed", "x")), Buffer.from([0xff])]);
		writeFileSync(raw, "keep\n");
		age(join(box, "claimed"), OLD);

		assert.deepEqual(await removeOrphanSidecars(folder, { now: NOW }), []);
	});

	void it("never removes the open session's own file, whatever its name or spelling", async () => {
		const folder = createTestDir();
		const own = file(join(folder, "log.jsonl.state"), OLD, "{}\n");

		assert.deepEqual(await removeOrphanSidecars(folder, { now: NOW, keep: relative(process.cwd(), own) }), []);
		assert.deepEqual(await names(folder), ["log.jsonl.state"]);
	});

	void it("never follows or removes a link that has a side file's name, or an inbox that holds a link", async () => {
		const folder = createTestDir();
		const target = createTestDir();
		const link = join(folder, "gone.jsonl.inbox");

		file(join(target, "keep.txt"), OLD);
		symlinkSync(target, link);
		lutimesSync(link, new Date(NOW - OLD), new Date(NOW - OLD));
		const box = inbox(join(folder, "other.jsonl"), OLD);
		symlinkSync(target, join(box, "receipts", "m-0000000b.json"));
		lutimesSync(join(box, "receipts", "m-0000000b.json"), new Date(NOW - OLD), new Date(NOW - OLD));
		age(join(box, "receipts"), OLD);

		assert.deepEqual(await removeOrphanSidecars(folder, { now: NOW }), []);
		assert.deepEqual(await names(target), ["keep.txt"]);
	});

	void it("removes nothing when the session file appears before the final check", async () => {
		const folder = createTestDir();
		const gone = join(folder, "gone.jsonl");
		file(`${gone}.ext`, OLD);

		const removed = await removeOrphanSidecars(folder, {
			now: NOW,
			beforeRemove: (sessionFile) => writeFileSync(sessionFile, "{}\n"),
		});

		assert.deepEqual(removed, []);
		assert.deepEqual(await names(folder), ["gone.jsonl", "gone.jsonl.ext"]);
	});

	void it("keeps a side file another process replaced after the inspection, even with the same size and date", async () => {
		const folder = createTestDir();
		const gone = join(folder, "gone.jsonl");
		file(`${gone}.ext`, OLD);

		await removeOrphanSidecars(folder, {
			now: NOW,
			beforeRemove: () => {
				file(`${gone}.ext.new`, OLD, "y\n");
				renameSync(`${gone}.ext.new`, `${gone}.ext`);
			},
		});

		assert.deepEqual(await names(folder), ["gone.jsonl.ext"]);
	});

	void it("keeps a receipt that lands in the inbox after the inspection, and the folders that hold it", async () => {
		const folder = createTestDir();
		const gone = join(folder, "gone.jsonl");
		const box = inbox(gone, OLD);
		oldReceipt(box);

		await removeOrphanSidecars(folder, {
			now: NOW,
			beforeRemove: () => writeReceipt(box, { id: "m-0000000c", verdict: "accepted", detail: "new" }),
		});

		assert.deepEqual(takeReceipt(box, "m-0000000c"), { id: "m-0000000c", verdict: "accepted", detail: "new" });
	});

	void it("removes nothing elsewhere when its folder is swapped for a link after the inspection", async () => {
		const parent = createTestDir();
		const folder = join(parent, "--work--");
		const elsewhere = createTestDir();
		mkdirSync(folder);
		file(join(folder, "gone.jsonl.ext"), OLD);
		const decoy = file(join(elsewhere, "gone.jsonl.ext"), OLD);

		await removeOrphanSidecars(folder, {
			now: NOW,
			beforeRemove: () => {
				renameSync(folder, `${folder}.moved`);
				symlinkSync(elsewhere, folder);
			},
		});

		assert.deepEqual(await names(elsewhere), [basename(decoy)]);
	});

	void it("sweeps every folder of Pi's sessions folder only for a session stored there", async () => {
		const root = join(createTestDir(), "sessions");
		const own = join(root, "--work--");
		const other = join(root, "--other--");
		mkdirSync(own, { recursive: true });
		mkdirSync(other, { recursive: true });
		const session = file(join(own, "s.jsonl"), 0);
		const ownOrphan = file(join(own, "gone.jsonl.state"), OLD);
		const otherOrphan = file(join(other, "gone.jsonl.state"), OLD);
		const elsewhere = createTestDir();
		const elsewhereSession = file(join(elsewhere, "s.jsonl"), 0);
		file(join(elsewhere, "gone.jsonl.state"), OLD);

		assert.deepEqual(await sweepOrphanSidecars(elsewhereSession, root, NOW), [], "a session elsewhere sweeps nothing");
		assert.deepEqual(await names(elsewhere), ["gone.jsonl.state", "s.jsonl"]);
		assert.deepEqual(await sweepOrphanSidecars(undefined, root, NOW), [], "a session without a file sweeps nothing");
		assert.deepEqual(
			(await sweepOrphanSidecars(session, relative(process.cwd(), root), NOW)).toSorted(),
			[ownOrphan, otherOrphan].toSorted(),
		);
	});

	void it("finds nothing in a folder that does not exist", async () => {
		assert.deepEqual(await removeOrphanSidecars(join(createTestDir(), "missing"), { now: NOW }), []);
	});
});
