import { mkdirSync } from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import {
	getHerdrCoreLabelsAsync,
	handOffHostedTerminal,
	type HerdrCoreTerminalLabels,
	type HostedTerminalCore,
	listFinishedHerdrCoreTerminalsAsync,
	startDetachedHerdrCoreProgramAsync,
	sweepOrphanedHostedTerminals,
} from "../herdr-core-cleanup.ts";
import {
	assert,
	createTestDir,
	describe,
	herdrCoreCalls,
	it,
	join,
	useOnlyFakeHerdrCore,
	writeExecutable,
	writeFileSync,
} from "../../../test/support/index.ts";

const OWNER = "pi-subagents.owner.v1";

const BACKGROUND = "pi-subagents.background.v1";

// WARNING: above every kernel's pid limit, so no process can hold it.
const GONE = `2147483646@${hostname()}`;

const ALIVE = `${process.pid}@${hostname()}`;

function useHerdrCoreOnPath() {
	const binary = writeExecutable(createTestDir(), "herdr-core", "#!/bin/sh\nexit 9\n");
	process.env.PATH = dirname(binary);

	return binary;
}

function fakeCore(terminals: Record<string, HerdrCoreTerminalLabels>, overrides: Partial<HostedTerminalCore> = {}) {
	const calls: string[] = [];

	const core: HostedTerminalCore = {
		listFinished: async (label) => {
			calls.push(`ls ${label}`);

			return Object.keys(terminals).filter((address) => terminals[address]?.state === "finished");
		},
		get: async (terminal) => {
			calls.push(`get ${terminal}`);
			const facts = terminals[terminal];

			if (!facts) throw new Error(`no terminal ${terminal}`);

			return { state: facts.state, labels: { ...facts.labels } };
		},
		remove: async (terminal) => {
			calls.push(`rm ${terminal}`);
			delete terminals[terminal];
		},
		startDetached: async (argv) => {
			calls.push(`run ${argv.join(" ")}`);

			return "t99";
		},
		...overrides,
	};

	return { core, calls, terminals };
}

function hosted(owner: string) {
	const facts: HerdrCoreTerminalLabels = { state: "live", labels: { [BACKGROUND]: "1", [OWNER]: owner } };

	return facts;
}

function finished(owner?: string) {
	const facts: HerdrCoreTerminalLabels = {
		state: "finished",
		labels: owner === undefined ? { [BACKGROUND]: "1" } : { [BACKGROUND]: "1", [OWNER]: owner },
	};

	return facts;
}

void describe("sweep of orphaned hosted terminals", () => {
	void it("removes each finished terminal whose owner is gone, and nothing else", async () => {
		const { core, calls, terminals } = fakeCore({
			t1: finished(GONE),
			t2: finished(ALIVE),
			t3: finished(),
			t4: finished(GONE),
			"vps/t5": finished(GONE),
		});

		const get = core.get;
		core.get = async (terminal) => (terminal === "t4" ? { ...(await get(terminal)), state: "live" } : get(terminal));

		await sweepOrphanedHostedTerminals(core);

		assert.deepEqual(Object.keys(terminals).toSorted(), ["t2", "t3", "t4", "vps/t5"]);
		assert.equal(calls[0], `ls ${BACKGROUND}=1`, "lists the hosted terminals by their label");
		assert.ok(calls.indexOf("get t1") < calls.indexOf("rm t1"), "reads a terminal again before removing it");
		assert.ok(!calls.includes("get vps/t5"), "never reads a terminal of another machine");
	});

	void it("goes on after a terminal it cannot read or remove", async () => {
		const { core, terminals } = fakeCore({ t1: finished(GONE), t2: finished(GONE), t3: finished(GONE) }, {});

		const { get, remove } = core;

		core.get = async (terminal) => {
			if (terminal === "t1") throw new Error("get t1 failed");

			return get(terminal);
		};

		core.remove = async (terminal) => {
			if (terminal === "t2") throw new Error("rm t2 failed");
			await remove(terminal);
		};

		await sweepOrphanedHostedTerminals(core);

		assert.deepEqual(Object.keys(terminals).toSorted(), ["t1", "t2"]);
	});

	void it("ends without an error when herdr-core cannot list", async () => {
		const { core } = fakeCore(
			{},
			{
				listFinished: async () => {
					throw new Error("no core");
				},
			},
		);

		await sweepOrphanedHostedTerminals(core);
	});

	void it("joins a sweep that runs already instead of starting another", async () => {
		const { core, calls } = fakeCore({ t1: finished(GONE) });

		await Promise.all([sweepOrphanedHostedTerminals(core), sweepOrphanedHostedTerminals(core)]);

		assert.equal(calls.filter((call) => call.startsWith("ls ")).length, 1);
		await sweepOrphanedHostedTerminals(core);
		assert.equal(calls.filter((call) => call.startsWith("ls ")).length, 2, "a later sweep runs again");
	});

	void it("leaves a terminal whose hosted marker is gone when it is read again", async () => {
		const { core, terminals } = fakeCore({ t7: { state: "finished", labels: { [OWNER]: GONE } } });

		await sweepOrphanedHostedTerminals(core);

		assert.deepEqual(Object.keys(terminals), ["t7"]);
	});

	void it("reaches, in later sweeps, the terminals that kept ones listed ahead of them", async () => {
		const kept = Array.from({ length: 50 }, (_, index) => [`t${index + 1}`, finished(ALIVE)] as const);
		const { core, terminals } = fakeCore(Object.fromEntries([...kept, ["t51", finished(GONE)]]));

		await sweepOrphanedHostedTerminals(core);
		await sweepOrphanedHostedTerminals(core);

		assert.ok(!("t51" in terminals), "the orphan behind 50 kept terminals is removed by the second sweep");
		assert.equal(Object.keys(terminals).length, 50, "every kept terminal stays");
	});

	void it("judges at most 50 terminals in one sweep", async () => {
		const many = Object.fromEntries(Array.from({ length: 60 }, (_, index) => [`t${index + 1}`, finished(GONE)]));
		const { core, terminals } = fakeCore(many);

		await sweepOrphanedHostedTerminals(core);

		assert.equal(Object.keys(terminals).length, 10);
	});
});

void describe("hand-off of a hosted terminal at its child's end", () => {
	void it("starts a reaper for its terminal when the owner is gone", async () => {
		const { core, calls } = fakeCore({ t7: hosted(GONE) });
		const binary = useHerdrCoreOnPath();

		await handOffHostedTerminal("t7", core);

		const run = calls.find((call) => call.startsWith("run "));
		assert.ok(run, calls.join("\n"));
		assert.ok(run.endsWith(`/src/mux/herdr-core-reaper.mjs ${binary} t7 60000 ${BACKGROUND}=1 ${OWNER}=${GONE}`), run);
		assert.ok(run.includes(process.execPath), "runs the reaper with this Pi's runtime");
	});

	for (const [name, labels] of [
		["the owner is alive", { [BACKGROUND]: "1", [OWNER]: ALIVE }],
		["the terminal names no owner", { [BACKGROUND]: "1" }],
		["the terminal lacks the hosted marker", { [OWNER]: GONE }],
	] as const) {
		void it(`starts nothing when ${name}`, async () => {
			const { core, calls } = fakeCore({ t7: { state: "live", labels } });

			await handOffHostedTerminal("t7", core);

			assert.deepEqual(calls, ["get t7"]);
		});
	}

	void it("leaves a terminal of another machine alone", async () => {
		const { core, calls } = fakeCore({ "vps/t7": hosted(GONE) });

		await handOffHostedTerminal("vps/t7", core);

		assert.ok(!calls.some((call) => call.startsWith("run ")), calls.join("\n"));
	});

	void it("names the terminal and its owner when no herdr-core binary is on PATH", async () => {
		const { core } = fakeCore({ t7: hosted(GONE) });
		process.env.PATH = createTestDir();

		await assert.rejects(handOffHostedTerminal("t7", core), new RegExp(`terminal t7 of gone owner ${GONE}`));
	});
});

function useTerminals() {
	const dir = createTestDir();
	const terminals = join(dir, "terminals");
	mkdirSync(terminals);
	const logFile = useOnlyFakeHerdrCore(dir);
	process.env.FAKE_HC_TERMINALS = terminals;

	return { dir, terminals, logFile };
}

void describe("herdr-core calls of the cleanup", () => {
	void it("lists the finished terminals that carry a label", async () => {
		const { terminals, logFile } = useTerminals();
		writeFileSync(join(terminals, "t7.json"), `{"address":"t7","state":"finished","labels":{"${BACKGROUND}":"1"}}`);
		writeFileSync(join(terminals, "t8.json"), `{"address":"t8","state":"live","labels":{"${BACKGROUND}":"1"}}`);
		writeFileSync(join(terminals, "t9.json"), '{"address":"t9","state":"finished","labels":{}}');

		assert.deepEqual(await listFinishedHerdrCoreTerminalsAsync(`${BACKGROUND}=1`), ["t7"]);
		assert.deepEqual(herdrCoreCalls(logFile), [`ls --all --json --label ${BACKGROUND}=1`]);
	});

	void it("reads a terminal's state and its string labels", async () => {
		const { terminals } = useTerminals();
		writeFileSync(
			join(terminals, "t7.json"),
			`{"address":"t7","state":"finished","labels":{"${OWNER}":"1@box","n":2}}`,
		);

		assert.deepEqual(await getHerdrCoreLabelsAsync("t7"), { state: "finished", labels: { [OWNER]: "1@box" } });
	});

	void it("starts a detached program that herdr-core removes once it exits", async () => {
		const { logFile } = useTerminals();
		delete process.env.FAKE_HC_TERMINALS;

		assert.equal(await startDetachedHerdrCoreProgramAsync(["node", "reaper.mjs"]), "t7");
		assert.deepEqual(herdrCoreCalls(logFile), ["run --bg --json --no-parent --rm --no-notify -- node reaper.mjs"]);
	});
});
