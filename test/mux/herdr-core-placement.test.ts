import { existsSync, mkdirSync } from "node:fs";
import {
	assert,
	createSurface,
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

// Placement contract: README "herdr-core children". The app adds a labeled terminal to the tab's outer split and
// halves the last pane there; a tab id it does not know becomes a new tab. The default minimums (50 columns, 12 rows
// in both halves of a split) decide when `auto` stops sharing the parent's tab.

const APP_LABELS = { "herdr.space": "spa1", "herdr.tab": "tb1" };

/** The fields of `hc get` that placement reads. */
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
	// Placement groups belong to one parent session; each test is its own parent.
	process.env.PI_SUBAGENT_SESSION = `parent-${dir}`;
	delete process.env.PI_SUBAGENT_HERDR_PLACEMENT;
	delete process.env.PI_SUBAGENT_HERDR_MIN_COLUMNS;
	delete process.env.PI_SUBAGENT_HERDR_MIN_ROWS;
	writeTerminal(terminals, "t1", caller);

	for (const [address, facts] of Object.entries(others)) writeTerminal(terminals, address, facts);

	return { logFile, appLog, terminals };
}

function writeTerminal(terminals: string, address: string, facts: TerminalFacts): void {
	writeFileSync(join(terminals, `${address}.json`), JSON.stringify({ address, state: "live", labels: {}, ...facts }));
}

function shownCaller(cols: number | undefined, rows: number | undefined): TerminalFacts {
	return { labels: { ...APP_LABELS, where: "~ / 1" }, cols, rows };
}

/** The app tab each started child was labeled with, in start order: "space/tab", or "" for a child without one. */
function startedTabs(logFile: string): string[] {
	return herdrCoreCalls(logFile)
		.filter((line) => line.startsWith("run "))
		.map((line) => {
			const space = /--label herdr\.space=(\S+)/.exec(line)?.[1];
			const tab = /--label herdr\.tab=(\S+)/.exec(line)?.[1];

			return space && tab ? `${space}/${tab}` : "";
		});
}

const OWN_TAB = /^spa1\/pi-subagents-[0-9a-f]{12}$/;

async function waitForLine(logFile: string, pattern: RegExp): Promise<string> {
	const deadline = Date.now() + 2000;

	while (Date.now() < deadline) {
		// The fake creates its log on its first call, which the asynchronous rename makes later.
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
		// 216 columns: halves of 108, then of 54 keep 50 columns; halving 54 would leave 27.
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
		// The app drew the first child narrower than half of the parent's pane.
		writeTerminal(terminals, "t7", { labels: APP_LABELS, parent: "t1", cols: 60, rows: 44 });
		await createSurface("two");

		const tabs = startedTabs(logFile);
		assert.equal(tabs[0], "spa1/tb1");
		assert.match(tabs[1], OWN_TAB);
	});

	void it("auto forgets a child that ended or left the tab, and halves the parent's pane again", async () => {
		const { logFile, terminals } = useFakes(shownCaller(216, 44));
		// 60 columns: the parent's 216 halve once (108); the first child's 108 would leave 54.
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
		// Closing a child kills and removes its terminal; hc then answers `get` with not_found (exit 3).
		rmSync(join(terminals, "t7.json"));
		await createSurface("two");

		assert.deepEqual(startedTabs(logFile), ["spa1/tb1", "spa1/tb1"]);
	});

	void it("auto counts the children of every policy: after two same-tab children the last pane is too narrow", async () => {
		// 216 columns: the first same-tab child halves the parent's pane (108), the second halves that child (54);
		// auto would halve the last pane, 54, into 27-column panes.
		const { logFile } = useFakes(shownCaller(216, 44));

		await createSurface("one", { policy: "same-tab" });
		await createSurface("two", { policy: "same-tab" });
		await createSurface("three");

		const tabs = startedTabs(logFile);
		assert.deepEqual(tabs.slice(0, 2), ["spa1/tb1", "spa1/tb1"]);
		assert.match(tabs[2], OWN_TAB);
	});

	void it("auto shares the tab after a same-tab child while the last pane, that child, still has room", async () => {
		// 400 columns: the same-tab child gets 200; auto halves that child's pane into 100-column halves.
		const { logFile } = useFakes(shownCaller(400, 44));

		await createSurface("one", { policy: "same-tab" });
		await createSurface("two");

		assert.deepEqual(startedTabs(logFile), ["spa1/tb1", "spa1/tb1"]);
	});

	void it("auto opens a tab of its own when the tab holds a pane it did not place, whose size it cannot know", async () => {
		// The person, another parent or a child of a child added t5 to the parent's tab.
		const { logFile } = useFakes(shownCaller(216, 44), { t5: { labels: APP_LABELS, cols: 108, rows: 44 } });

		await createSurface("one");

		assert.match(startedTabs(logFile)[0], OWN_TAB);
	});

	void it("auto gives a child a tab of its own when the parent's pane size is unknown", async () => {
		const { logFile } = useFakes(shownCaller(undefined, undefined));

		await createSurface("one");

		assert.match(startedTabs(logFile)[0], OWN_TAB);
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

	// README "herdr-core children": same-tab puts every child in the parent's tab and the app picks the direction.
	void it("same-tab keeps every child in the parent's tab, without a size check", async () => {
		const { logFile } = useFakes(shownCaller(40, 10));
		process.env.PI_SUBAGENT_HERDR_PLACEMENT = "same-tab";

		await createSurface("one");
		await createSurface("two");

		assert.deepEqual(startedTabs(logFile), ["spa1/tb1", "spa1/tb1"]);
	});

	// The values are exactly auto, tab and same-tab: a removed value fails the launch and names the variable.
	for (const value of ["right", "down", "right-stack", "down-stack"]) {
		void it(`rejects the removed placement value ${value}, naming the variable and the expected values`, async () => {
			const { logFile } = useFakes(shownCaller(216, 44));
			process.env.PI_SUBAGENT_HERDR_PLACEMENT = value;

			await assert.rejects(
				createSurface("one"),
				new RegExp(`Invalid PI_SUBAGENT_HERDR_PLACEMENT value "${value}"\\. Expected auto, tab, or same-tab\\.`),
			);
			assert.deepEqual(startedTabs(logFile), []);
		});
	}

	void it("a child of a terminal the app does not show opens where its nearest shown ancestor is", async () => {
		// t1 is a background child's hidden terminal; t0, its parent, is the top-level Pi's pane.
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

		// 32 characters: "pi-", 22 readable characters, then "-" and 6 hex digits.
		assert.match(names[0], /^pi-reviewer-auth-implemen-[0-9a-f]{6}$/);
		assert.ok(names[0].length <= 32, names[0]);
		assert.match(names[1], /^pi-child-[0-9a-f]{6}$/);
	});
});
