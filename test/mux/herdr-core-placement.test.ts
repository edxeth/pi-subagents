import { existsSync, mkdirSync } from "node:fs";
import {
	assert,
	createTestDir,
	describe,
	herdrCoreCalls,
	it,
	join,
	readFileSync,
	rmSync,
	useOnlyFakeHerdrCore,
	writeFakeHerdrApp,
	writeFileSync,
} from "../support/index.ts";
import type * as Placement from "../../src/mux/herdr-core-placement.ts";
import type { SurfaceOwner } from "../../src/types.ts";
import { createSurface, releaseGroupedPlacement } from "../support/project.ts";

const APP_LABELS = { "herdr.space": "spa1", "herdr.tab": "tb1" };

interface TerminalFacts {
	state?: "live" | "finished";
	parent?: string;
	labels?: Record<string, string>;
	cols?: number;
	rows?: number;
}

function useFakes(caller: TerminalFacts, others: Record<string, TerminalFacts> = {}) {
	const dir = createTestDir();
	const terminals = join(dir, "terminals");
	mkdirSync(terminals);
	const logFile = useOnlyFakeHerdrCore(dir);
	const appLog = writeFakeHerdrApp(dir);
	process.env.FAKE_HC_TERMINALS = terminals;
	process.env.PI_SUBAGENT_SESSION = `parent-${dir}`;
	delete process.env.PI_SUBAGENT_HERDR_PLACEMENT;
	delete process.env.PI_SUBAGENT_HERDR_MIN_COLUMNS;
	delete process.env.PI_SUBAGENT_HERDR_MIN_ROWS;
	writeTerminal(terminals, "t1", caller);

	for (const [address, facts] of Object.entries(others)) writeTerminal(terminals, address, facts);

	return { logFile, appLog, terminals };
}

function writeTerminal(terminals: string, address: string, facts: TerminalFacts) {
	writeFileSync(join(terminals, `${address}.json`), JSON.stringify({ address, state: "live", labels: {}, ...facts }));
}

function shownCaller(cols: number | undefined, rows: number | undefined) {
	return { labels: { ...APP_LABELS, where: "~ / 1" }, cols, rows };
}

function startedTabs(logFile: string) {
	return herdrCoreCalls(logFile)
		.filter((line) => line.startsWith("run "))
		.map((line) => {
			const space = /--label herdr\.space=(\S+)/.exec(line)?.[1];
			const tab = /--label herdr\.tab=(\S+)/.exec(line)?.[1];

			return space && tab ? `${space}/${tab}` : "";
		});
}

const OWN_TAB = /^spa1\/pi-subagents-[0-9a-f]{12}$/;

async function waitForLine(logFile: string, pattern: RegExp) {
	const deadline = Date.now() + 2000;

	while (Date.now() < deadline) {
		const line = (existsSync(logFile) ? readFileSync(logFile, "utf8") : "")
			.split("\n")
			.find((candidate) => pattern.test(candidate));

		if (line) return line;
		// oxlint-disable-next-line no-await-in-loop -- polls the fake's log until the asynchronous rename reaches it.
		await new Promise((resolve) => setTimeout(resolve, 20));
	}

	throw new assert.AssertionError({ message: `no call matched ${pattern}: ${readFileSync(logFile, "utf8")}` });
}

void describe("herdr-core child placement", () => {
	void it("auto shares the parent's tab while the halved pane keeps 50 columns, then opens a tab of its own", async () => {
		const { logFile, appLog } = useFakes(shownCaller(216, 44));

		for (const name of ["one", "two", "[worker] Three"]) {
			// oxlint-disable-next-line no-await-in-loop -- each placement depends on the children placed before it.
			await createSurface(name);
		}

		const tabs = startedTabs(logFile);
		assert.deepEqual(tabs.slice(0, 2), ["spa1/tb1", "spa1/tb1"]);
		assert.match(tabs[2], OWN_TAB);
		const ownTab = tabs[2].slice("spa1/".length);
		assert.equal(await waitForLine(appLog, /^do tab\.rename/), `do tab.rename --id ${ownTab} --name [worker] Three`);
	});

	void it("auto opens the first child in a tab of its own when halving the parent's pane leaves under 50 columns", async () => {
		const { logFile } = useFakes(shownCaller(90, 44));

		await createSurface("one");

		assert.match(startedTabs(logFile)[0], OWN_TAB);
	});

	void it("auto keeps 12 rows: a pane too short is never shared", async () => {
		const { logFile } = useFakes(shownCaller(216, 11));

		await createSurface("one");

		assert.match(startedTabs(logFile)[0], OWN_TAB);
	});

	void it("auto honors PI_SUBAGENT_HERDR_MIN_COLUMNS", async () => {
		const { logFile } = useFakes(shownCaller(216, 44));
		process.env.PI_SUBAGENT_HERDR_MIN_COLUMNS = "120";

		await createSurface("one");

		assert.match(startedTabs(logFile)[0], OWN_TAB);
	});

	void it("auto trusts a drawn pane's reported size when it is smaller than the halving predicts", async () => {
		const { logFile, terminals } = useFakes(shownCaller(216, 44));

		await createSurface("one");
		writeTerminal(terminals, "t7", { labels: APP_LABELS, parent: "t1", cols: 60, rows: 44 });
		await createSurface("two");

		const tabs = startedTabs(logFile);
		assert.equal(tabs[0], "spa1/tb1");
		assert.match(tabs[1], OWN_TAB);
	});

	void it("auto forgets a child that ended or left the tab, and halves the parent's pane again", async () => {
		const { logFile, terminals } = useFakes(shownCaller(216, 44));
		process.env.PI_SUBAGENT_HERDR_MIN_COLUMNS = "60";

		await createSurface("one");
		writeTerminal(terminals, "t7", { state: "finished", labels: APP_LABELS, parent: "t1", cols: 108, rows: 44 });
		await createSurface("two");
		writeTerminal(terminals, "t8", {
			labels: { "herdr.space": "spa1", "herdr.tab": "tb9" },
			parent: "t1",
			cols: 108,
			rows: 44,
		});
		await createSurface("three");

		assert.deepEqual(startedTabs(logFile), ["spa1/tb1", "spa1/tb1", "spa1/tb1"]);
	});

	void it("auto forgets a child whose terminal was removed after it ended", async () => {
		const { logFile, terminals } = useFakes(shownCaller(216, 44));
		process.env.PI_SUBAGENT_HERDR_MIN_COLUMNS = "60";

		await createSurface("one");
		rmSync(join(terminals, "t7.json"));
		await createSurface("two");

		assert.deepEqual(startedTabs(logFile), ["spa1/tb1", "spa1/tb1"]);
	});

	void it("auto counts the children of every policy: after two same-tab children the last pane is too narrow", async () => {
		const { logFile } = useFakes(shownCaller(216, 44));

		await createSurface("one", { policy: "same-tab" });
		await createSurface("two", { policy: "same-tab" });
		await createSurface("three");

		const tabs = startedTabs(logFile);
		assert.deepEqual(tabs.slice(0, 2), ["spa1/tb1", "spa1/tb1"]);
		assert.match(tabs[2], OWN_TAB);
	});

	void it("auto shares the tab after a same-tab child while the last pane, that child, still has room", async () => {
		const { logFile } = useFakes(shownCaller(400, 44));

		await createSurface("one", { policy: "same-tab" });
		await createSurface("two");

		assert.deepEqual(startedTabs(logFile), ["spa1/tb1", "spa1/tb1"]);
	});

	void it("auto opens a tab of its own when the tab holds a pane it did not place, whose size it cannot know", async () => {
		const { logFile } = useFakes(shownCaller(216, 44), { t5: { labels: APP_LABELS, cols: 108, rows: 44 } });

		await createSurface("one");

		assert.match(startedTabs(logFile)[0], OWN_TAB);
	});

	void it("auto gives a child a tab of its own when the parent's pane size is unknown", async () => {
		const { logFile } = useFakes(shownCaller(undefined, undefined));

		await createSurface("one");

		assert.match(startedTabs(logFile)[0], OWN_TAB);
	});

	void it("auto opens a separate tab of its own for every child that does not fit the parent's tab", async () => {
		const { logFile } = useFakes(shownCaller(144, 38));

		for (const name of ["one", "two", "three"]) {
			// oxlint-disable-next-line no-await-in-loop -- each placement depends on the children placed before it.
			await createSurface(name);
		}

		const tabs = startedTabs(logFile);
		assert.equal(tabs[0], "spa1/tb1");
		assert.match(tabs[1], OWN_TAB);
		assert.match(tabs[2], OWN_TAB);
		assert.notEqual(tabs[1], tabs[2]);
	});

	void it("tab opens every child in a new tab of the parent's space, named after the child", async () => {
		const { logFile, appLog } = useFakes(shownCaller(216, 44));
		process.env.PI_SUBAGENT_HERDR_PLACEMENT = "tab";

		await createSurface("[a] First");
		await createSurface("[b] Second");

		const tabs = startedTabs(logFile);
		assert.match(tabs[0], OWN_TAB);
		assert.match(tabs[1], OWN_TAB);
		assert.notEqual(tabs[0], tabs[1]);
		await waitForLine(appLog, /--name \[b\] Second$/);
		assert.match(
			readFileSync(appLog, "utf8"),
			new RegExp(`do tab.rename --id ${tabs[0].slice(5)} --name \\[a\\] First`),
		);
	});

	void it("an agent's placement policy overrides the parent's default", async () => {
		const { logFile } = useFakes(shownCaller(216, 44));
		process.env.PI_SUBAGENT_HERDR_PLACEMENT = "tab";

		await createSurface("one", { policy: "same-tab" });

		assert.deepEqual(startedTabs(logFile), ["spa1/tb1"]);
	});

	void it("same-tab keeps every child in the parent's tab, without a size check", async () => {
		const { logFile } = useFakes(shownCaller(40, 10));
		process.env.PI_SUBAGENT_HERDR_PLACEMENT = "same-tab";

		await createSurface("one");
		await createSurface("two");

		assert.deepEqual(startedTabs(logFile), ["spa1/tb1", "spa1/tb1"]);
	});

	void it("rejects an unknown placement value, naming the variable and the expected values", async () => {
		const { logFile } = useFakes(shownCaller(216, 44));
		process.env.PI_SUBAGENT_HERDR_PLACEMENT = "sideways";

		await assert.rejects(
			createSurface("one"),
			/Invalid PI_SUBAGENT_HERDR_PLACEMENT value "sideways"\. Expected auto, tab, same-tab, or grouped\./,
		);
		assert.deepEqual(startedTabs(logFile), []);
	});

	void it("a child of a terminal the app does not show opens where its nearest shown ancestor is", async () => {
		const { logFile } = useFakes({ labels: { where: "t1" }, parent: "t0" }, { t0: shownCaller(216, 44) });

		await createSurface("grandchild");

		const run = herdrCoreCalls(logFile).find((line) => line.startsWith("run "));
		assert.match(run ?? "", /--parent t1 /);
		assert.deepEqual(startedTabs(logFile), ["spa1/tb1"]);
	});

	void it("a child has no pane when no ancestor is shown in the app", async () => {
		const { logFile } = useFakes({ labels: { where: "t1" }, parent: "t0" }, { t0: { labels: {} } });

		await createSurface("worker");

		assert.deepEqual(startedTabs(logFile), [""]);
	});

	void it("names each child terminal after the child, within hc's 32 name characters", async () => {
		const { logFile } = useFakes(shownCaller(216, 44));

		await createSurface("[reviewer] Auth implementation review of the login flow");
		await createSurface("***");

		const names = herdrCoreCalls(logFile)
			.filter((line) => line.startsWith("run "))
			.map((line) => /--name (\S+)/.exec(line)?.[1] ?? "");

		assert.match(names[0], /^pi-reviewer-auth-implemen-[0-9a-f]{6}$/);
		assert.ok(names[0].length <= 32, names[0]);
		assert.match(names[1], /^pi-child-[0-9a-f]{6}$/);
	});
});

let ownerCount = 0;

function newOwner(title?: string) {
	ownerCount += 1;

	return { sessionId: `owner-${process.pid}-${ownerCount}`, title } satisfies SurfaceOwner;
}

// WARNING: the query makes Node evaluate the module a second time, as Pi's /reload does; its state must come from the first.
const reloadedPlacement: typeof Placement = await import(
	new URL("../../src/mux/herdr-core-placement.ts?reload", import.meta.url).href
);

async function launchGrouped(names: readonly string[], owner: SurfaceOwner) {
	for (const name of names) {
		// oxlint-disable-next-line no-await-in-loop -- each placement depends on the children placed before it.
		await createSurface(name, { policy: "grouped", owner });
	}
}

void describe("herdr-core grouped placement", () => {
	void it("splits the parent's tab like auto, then shares an overflow tab that is named after its child until a second child joins", async () => {
		const { logFile, appLog } = useFakes(shownCaller(144, 38));

		const owner = newOwner("Auth review");

		await launchGrouped(["one", "two"], owner);
		const shared = startedTabs(logFile)[1].slice("spa1/".length);
		assert.equal(await waitForLine(appLog, /^do tab\.rename/), `do tab.rename --id ${shared} --name two`);
		await launchGrouped(["three"], owner);

		const tabs = startedTabs(logFile);
		assert.equal(tabs[0], "spa1/tb1");
		assert.match(tabs[1], OWN_TAB);
		assert.equal(tabs[2], tabs[1]);
		await waitForLine(appLog, new RegExp(`--id ${shared} --name Auth review agents$`));
	});

	void it("numbers the shared tabs of one session, and names an untitled session's tabs Pi agents", async () => {
		const { logFile, appLog } = useFakes(shownCaller(144, 38));

		await launchGrouped(["one", "two", "three", "four", "five"], newOwner());

		const tabs = startedTabs(logFile).map((tab) => tab.slice("spa1/".length));
		assert.deepEqual([tabs[2] === tabs[1], tabs[4] === tabs[3], tabs[3] === tabs[1]], [true, true, false]);
		await waitForLine(appLog, new RegExp(`--id ${tabs[1]} --name Pi agents$`));
		await waitForLine(appLog, new RegExp(`--id ${tabs[3]} --name Pi agents 2$`));
	});

	void it("sizes a fresh shared tab by the parent's pane before the first split, even while the parent still reports that width", async () => {
		const { logFile } = useFakes(shownCaller(144, 38));

		await launchGrouped(["one", "two", "three", "four"], newOwner("Fan-out"));

		const tabs = startedTabs(logFile);
		assert.equal(tabs[0], "spa1/tb1");
		assert.equal(tabs[2], tabs[1]);
		assert.notEqual(tabs[3], tabs[1]);
		assert.match(tabs[3], OWN_TAB);
	});

	void it("drops the pre-split size once the parent's tab reports a smaller display: the next shared tab takes one child", async () => {
		const { logFile, terminals } = useFakes(shownCaller(144, 38));
		const owner = newOwner("Moved");

		await launchGrouped(["one"], owner);
		writeTerminal(terminals, "t1", shownCaller(45, 38));
		writeTerminal(terminals, "t7", { labels: APP_LABELS, parent: "t1", cols: 45, rows: 38 });
		await launchGrouped(["two", "three"], owner);

		const tabs = startedTabs(logFile);
		assert.match(tabs[1], OWN_TAB);
		assert.match(tabs[2], OWN_TAB);
		assert.notEqual(tabs[2], tabs[1]);
	});

	void it("does not split a shared tab whose smallest pane would drop under the minimum, though the newest pane has room", async () => {
		const { logFile, terminals } = useFakes(shownCaller(200, 44));
		process.env.PI_SUBAGENT_HERDR_MIN_COLUMNS = "40";
		const owner = newOwner("Resize");

		await launchGrouped(["one", "two", "three", "four"], owner);
		const shared = startedTabs(logFile)[2];
		const sharedLabels = { "herdr.space": "spa1", "herdr.tab": shared.slice("spa1/".length) };
		writeTerminal(terminals, "t9", { labels: sharedLabels, parent: "t1", cols: 70, rows: 44 });
		writeTerminal(terminals, "t10", { labels: sharedLabels, parent: "t1", cols: 130, rows: 44 });
		await launchGrouped(["five"], owner);

		const tabs = startedTabs(logFile);
		assert.deepEqual(tabs.slice(0, 4), ["spa1/tb1", "spa1/tb1", shared, shared]);
		assert.match(tabs[4], OWN_TAB);
		assert.notEqual(tabs[4], shared);
	});

	void it("forgets a session's shared tab when that session ends", async () => {
		const { logFile } = useFakes(shownCaller(144, 38));
		const owner = newOwner("Ended");

		await launchGrouped(["one", "two"], owner);
		releaseGroupedPlacement(owner.sessionId);
		await launchGrouped(["three"], owner);

		const tabs = startedTabs(logFile);
		assert.match(tabs[2], OWN_TAB);
		assert.notEqual(tabs[2], tabs[1]);
	});

	void it("auto keeps its pre-reload behavior: after /reload a child it placed is unknown, so the next child gets a tab of its own", async () => {
		const { logFile } = useFakes(shownCaller(216, 44));

		await createSurface("one");
		reloadedPlacement.createHerdrCoreChildSurface("two", { parentClosePolicy: "terminate", policy: "auto" });

		const tabs = startedTabs(logFile);
		assert.equal(tabs[0], "spa1/tb1");
		assert.match(tabs[1], OWN_TAB);
	});

	void it("does not reuse a shared tab that holds a terminal another parent, agent or user put there", async () => {
		const { logFile, terminals } = useFakes(shownCaller(144, 38));
		const owner = newOwner("Foreign");

		await launchGrouped(["one", "two"], owner);
		const shared = startedTabs(logFile)[1];
		writeTerminal(terminals, "t50", {
			labels: { "herdr.space": "spa1", "herdr.tab": shared.slice("spa1/".length) },
			cols: 72,
			rows: 38,
		});
		await launchGrouped(["three"], owner);

		const tabs = startedTabs(logFile);
		assert.match(tabs[2], OWN_TAB);
		assert.notEqual(tabs[2], shared);
	});

	void it("never brings back a shared tab whose children are gone: the next overflow child opens a new one", async () => {
		const { logFile, terminals } = useFakes(shownCaller(144, 38));
		const owner = newOwner("Closed");

		await launchGrouped(["one", "two"], owner);
		rmSync(join(terminals, "t8.json"));
		await launchGrouped(["three"], owner);

		const tabs = startedTabs(logFile);
		assert.match(tabs[2], OWN_TAB);
		assert.notEqual(tabs[2], tabs[1]);
	});

	void it("keeps the shared tabs of two sessions in one process apart", async () => {
		const { logFile } = useFakes(shownCaller(144, 38));
		const first = newOwner("First");
		const second = newOwner("Second");

		await launchGrouped(["one", "two"], first);
		await launchGrouped(["three"], second);
		await launchGrouped(["four"], first);

		const tabs = startedTabs(logFile);
		assert.match(tabs[2], OWN_TAB);
		assert.notEqual(tabs[2], tabs[1]);
		assert.equal(tabs[3], tabs[1]);
	});

	void it("keeps its shared tab across /reload, when a new evaluation of the module places the next child", async () => {
		const { logFile } = useFakes(shownCaller(144, 38));
		const owner = newOwner("Reload");

		await launchGrouped(["one", "two"], owner);
		reloadedPlacement.createHerdrCoreChildSurface("three", {
			parentClosePolicy: "terminate",
			policy: "grouped",
			owner,
		});

		const tabs = startedTabs(logFile);
		assert.equal(tabs[2], tabs[1]);
	});

	void it("refuses an overflow child without the parent session that owns the shared tab", async () => {
		const { logFile } = useFakes(shownCaller(90, 38));

		await assert.rejects(createSurface("one", { policy: "grouped" }), /grouped placement of child "one" needs/);
		assert.deepEqual(startedTabs(logFile), []);
	});
});
