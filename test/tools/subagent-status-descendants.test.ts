import { spawnSync } from "node:child_process";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { takeDueAttentionAlerts } from "../../src/runtime/attention-alerts.ts";
import { chargeObservationBytes, OBSERVATION_TASK_BYTES } from "../../src/runtime/observation-ledger.ts";
import { openParentInbox } from "../../src/runtime/parent-inbox.ts";
import { openTreeDirectory } from "../../src/runtime/tree-identity.ts";
import { writeChildStateSidecar } from "../../src/session/child-state-sidecar.ts";
import { inboxPathForSession } from "../../src/session/inbox.ts";
import {
	type MemberRecord,
	memberIdForInbox,
	ROOT_MEMBER_ID,
	writeMemberRecord,
} from "../../src/session/tree-directory.ts";
import { registerParentMessaging } from "../../src/tools/parent-messaging.ts";
import { registerSubagentStatusTool } from "../../src/tools/subagent-status-tool.ts";
import { TRANSCRIPT_READING_GUIDE } from "../../src/tools/subagent-transcript-export.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { afterEach, assert, createTestDir, describe, it, join } from "../support/index.ts";
import { extensionContext, toolContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { resetSubagentStateForTest, setRunningSubagentForTest } from "../support/project.ts";
import { childStateFixture, OBSERVATION_T0, ObservationSession, textBlock } from "../support/observation-sessions.ts";
import { sessionShutdownEvent, sessionStartEvent } from "./extension-events.ts";

/**
 * `subagent_status` through the tree directory (ADR 0006, "Observation";
 * ticket 13): a member observes its descendants at any depth, and nobody
 * else. The top-level session runs the real main-extension registrations
 * (messaging binds its tree, the status tool reads it); the members below it
 * are member records, state files and session files written the way their
 * own runtimes write them.
 */

/** 12:01:05 UTC: 65 s after the fixture sessions start. */
const NOW = OBSERVATION_T0 + 65_000;

/** A member record written when the run started, a minute before the fixtures' state. */
const RUN_STARTED = OBSERVATION_T0 - 60_000;

const ACTIVE = { lastActivityAt: NOW - 5000 };

const cleanups: Array<() => void> = [];

afterEach(() => {
	for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
	resetSubagentStateForTest();
});

interface Observer {
	directory: string;
	inbox: string;
	recorder: ExtensionRecorder;
	observe(params: { who?: string; detail?: "status" | "steps" | "transcript"; limit?: number }): Promise<{
		text: string;
		isError: boolean;
		terminate: boolean;
	}>;
}

function observeWith(recorder: ExtensionRecorder, ctx: ReturnType<typeof toolContext>): Observer["observe"] {
	return async (params) => {
		const tool = recorder.tools.get("subagent_status");
		assert.ok(tool, "subagent_status is registered");
		const result = await tool.execute("call-status", params, undefined, undefined, ctx);
		const text = result.content.map((block) => (block.type === "text" ? block.text : "")).join("");

		return { text, isError: result.isError === true, terminate: result.terminate === true };
	};
}

/** The top-level session: the main extension's messaging and status registrations, its tree opened by a first launch. */
function startTopLevel(env: NodeJS.ProcessEnv = {}): Observer {
	const savedRoot = process.env.PI_ARTIFACT_PROJECT_ROOT;
	process.env.PI_ARTIFACT_PROJECT_ROOT = createTestDir();
	const cwd = createTestDir();
	const sessionManager = SessionManager.create(cwd, cwd);
	const recorder = new ExtensionRecorder();
	const ctx = extensionContext({ mode: "print", hasUI: false, cwd, sessionManager, isIdle: () => false });

	registerParentMessaging(recorder.api, () => true, env, { pollIntervalMs: 20 });
	registerSubagentStatusTool(recorder.api, () => true, env);
	recorder.emit(sessionStartEvent(), ctx);
	recorder.emit({ type: "input", text: "next task", source: "interactive" }, ctx);
	const inbox = openParentInbox(sessionManager.getSessionFile(), env);
	const directory = openTreeDirectory(env);

	cleanups.push(() => {
		recorder.emit(sessionShutdownEvent(), ctx);
		globalThis.piSubagentsTopLevelTreeV1 = undefined;

		if (savedRoot === undefined) delete process.env.PI_ARTIFACT_PROJECT_ROOT;
		else process.env.PI_ARTIFACT_PROJECT_ROOT = savedRoot;
	});

	return {
		directory,
		inbox,
		recorder,
		observe: observeWith(recorder, toolContext({ hasUI: false, cwd, sessionManager })),
	};
}

interface Placed {
	id: string;
	name: string;
	inbox: string;
	sessionFile: string;
}

interface MemberOptions {
	agent?: string;
	noSession?: boolean;
	state?: MemberRecord["state"];
	pid?: number;
	updatedAt?: number;
}

/** A member's own record in the tree directory, as its runtime writes it at the start of its run. */
function addMember(directory: string, name: string, parentInbox: string, options: MemberOptions = {}): Placed {
	const sessionFile = join(createTestDir(), `${name}.jsonl`);
	const inbox = inboxPathForSession(sessionFile);
	const id = memberIdForInbox(inbox);

	writeMemberRecord(directory, {
		id,
		name,
		agent: options.agent ?? "worker",
		inbox,
		parentInbox,
		sessionFile: options.noSession ? undefined : sessionFile,
		cwd: "/work",
		messageTo: "parent, children",
		messageFrom: "parent, children",
		state: options.state ?? "running",
		pid: options.pid ?? process.pid,
		updatedAt: options.updatedAt ?? RUN_STARTED,
	});

	return { id, name, inbox, sessionFile };
}

/** The same member as this process's running direct child, as a launch registers it. */
function asRunningChild(member: Placed, runId: string, overrides: Partial<RunningSubagent> = {}): RunningSubagent {
	const running: RunningSubagent = {
		id: runId,
		name: member.name,
		task: `Task for ${member.name}`,
		agent: "worker",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		startTime: RUN_STARTED,
		sessionFile: member.sessionFile,
		...overrides,
	};

	setRunningSubagentForTest(running);

	return running;
}

/** The pid of a process that has exited: a record that still says running for it reads as exited. */
function deadPid(): number {
	const child = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });

	return Number(child.stdout);
}

/** root → lead (a running direct child) → fixer (a grandchild only the tree directory knows). */
function rootLeadFixer(env: NodeJS.ProcessEnv = {}) {
	const root = startTopLevel(env);
	const lead = addMember(root.directory, "lead", root.inbox);
	asRunningChild(lead, "lead-run");
	const fixer = addMember(root.directory, "fixer", lead.inbox);

	return { root, lead, fixer };
}

void describe("the top-level session observes a grandchild (ADR 0006, Observation; ticket 13)", () => {
	void it("reads the grandchild's status and steps by tree path, id and name, and is told it gets no alerts", async (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: NOW });
		const { root, fixer } = rootLeadFixer();
		writeChildStateSidecar(
			fixer.sessionFile,
			childStateFixture({
				...ACTIVE,
				runningTools: [{ id: "call-1", name: "bash", args: '{"command":"npm test"}', startedAt: NOW - 5000 }],
			}),
		);
		const session = new ObservationSession();
		session.user("Fix the schema.");
		session.assistant([textBlock("Running the tests.")]);
		session.write(fixer.sessionFile);

		const status = await root.observe({ who: "root/lead/fixer" });
		assert.equal(status.isError, false, status.text);
		const lines = status.text.split("\n");
		assert.match(lines[0], /^Observation data from the pi-subagents runtime at 12:01:05 UTC\./);
		assert.equal(lines[1], `fixer [${fixer.id}] (worker) · root/lead/fixer · generation ${process.pid}.1`);
		assert.equal(lines[2], "alerts: none for you: needs-attention alerts about fixer go only to its parent, lead.");
		assert.equal(lines[3], "state: running tools for 1m 5s");
		assert.match(status.text, /^running: bash \{"command":"npm test"\} · 5s$/m);

		const steps = await root.observe({ who: fixer.id, detail: "steps" });
		assert.match(
			steps.text,
			new RegExp(`^fixer \\[${fixer.id}\\] \\(worker\\) · root/lead/fixer steps along the active branch`, "m"),
		);
		assert.match(steps.text, /^12:00:01 assistant: "Running the tests\." \(18 chars\)$/m);

		const byName = await root.observe({ who: "fixer" });
		assert.match(
			byName.text,
			/fixer \[[0-9a-f]{8}\]: status unchanged since 12:01:05 UTC\./,
			"one target, whatever its address",
		);
	});

	void it("shows a direct child with its running record's facts and no alerts line", async (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: NOW });
		const { root, lead } = rootLeadFixer();
		writeChildStateSidecar(lead.sessionFile, childStateFixture(ACTIVE));

		// A distinct limit per call: each is a new target, so none reads as unchanged.
		for (const [index, who] of ["lead-run", "lead", "root/lead", lead.id].entries()) {
			// oxlint-disable-next-line no-await-in-loop -- one call per address, each asserted on its own
			const { text } = await root.observe({ who, detail: "steps", limit: index + 1 });
			assert.match(text, /^lead \[lead-run\] \(worker\) · root\/lead steps: no transcript yet/m, who);
		}

		const { text } = await root.observe({ who: "lead" });
		assert.match(
			text,
			new RegExp(`^lead \\[lead-run\\] \\(worker\\) · root/lead · background · generation ${process.pid}\\.1$`, "m"),
		);
		assert.doesNotMatch(text, /^alerts:/m);
	});

	void it("lists running descendants at any depth, direct children first, then by tree path", async (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: NOW });
		const { root, lead, fixer } = rootLeadFixer();
		const probe = addMember(root.directory, "probe", fixer.inbox, { agent: "scout" });
		const alpha = addMember(root.directory, "alpha", lead.inbox);
		addMember(root.directory, "ended", lead.inbox, { state: "exited" });
		addMember(root.directory, "crashed", lead.inbox, { pid: deadPid() });
		writeChildStateSidecar(
			fixer.sessionFile,
			childStateFixture({ ...ACTIVE, context: { tokens: 1, window: 4, percent: 25 } }),
		);

		const { text } = await root.observe({});
		assert.deepEqual(text.split("\n").slice(1), [
			"Running descendants (4): your direct children first, then the members below them by tree path:",
			"- lead [lead-run] (worker) · root/lead · state unknown · background",
			`- alpha [${alpha.id}] (worker) · root/lead/alpha · state unknown`,
			`- fixer [${fixer.id}] (worker) · root/lead/fixer · running tools 1m 5s · ctx 25%`,
			`- probe [${probe.id}] (scout) · root/lead/fixer/probe · state unknown`,
		]);
	});

	void it("shows at most 20 roster lines", async () => {
		const { root, lead } = rootLeadFixer();

		for (let n = 1; n <= 22; n++) addMember(root.directory, `w${String(n).padStart(2, "0")}`, lead.inbox);
		const lines = (await root.observe({})).text.split("\n");

		assert.equal(lines[1].startsWith("Running descendants (24)"), true, lines[1]);
		assert.equal(lines.filter((line) => line.startsWith("- ")).length, 20);
		assert.equal(lines.at(-1), "… 4 more running descendants");
	});

	void it("refuses the top-level session itself, its missing parent and an unknown member, with the observable list", async () => {
		const { root, fixer } = rootLeadFixer();

		const self = await root.observe({ who: "root" });
		assert.equal(self.isError, true);
		assert.equal(self.text, 'Refused: "root" is you; you observe only the members below you.');

		const parent = await root.observe({ who: "parent" });
		assert.equal(
			parent.text,
			`Refused: "parent" is not a member you can observe. You can observe: lead (worker, id lead-run, root/lead), fixer (worker, id ${fixer.id}, root/lead/fixer).`,
		);
	});

	void it("exports a grandchild's transcript and hands out the reading guide", async () => {
		const { root, fixer } = rootLeadFixer();
		const session = new ObservationSession();
		session.assistant([textBlock("Done with the schema.")]);
		session.write(fixer.sessionFile);
		writeChildStateSidecar(fixer.sessionFile, childStateFixture());

		const { text, isError } = await root.observe({ who: "root/lead/fixer", detail: "transcript" });
		assert.equal(isError, false, text);
		assert.match(
			text,
			new RegExp(`^fixer \\[${fixer.id}\\] transcript exported to .+/fixer-${fixer.id}-.+\\.jsonl$`, "m"),
		);
		assert.ok(text.includes(`Reading guide: ${TRANSCRIPT_READING_GUIDE}.`));
	});

	void it("gives a no-session grandchild status only", async (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: NOW });
		const root = startTopLevel();
		const lead = addMember(root.directory, "lead", root.inbox);
		const scout = addMember(root.directory, "scout", lead.inbox, { noSession: true });
		// Its state file sits beside the session path its launch named, next to its inbox.
		writeChildStateSidecar(scout.sessionFile, childStateFixture({ ...ACTIVE, transcript: false }));

		const status = await root.observe({ who: "root/lead/scout" });
		assert.match(status.text, /^state: running tools for 1m 5s$/m);
		assert.match(status.text, /^flags: no-session$/m);

		const steps = await root.observe({ who: "scout", detail: "steps" });
		assert.match(
			steps.text,
			/steps: not available: this child runs with no-session and writes no transcript\. Status:/,
		);
		const transcript = await root.observe({ who: "scout", detail: "transcript" });
		assert.match(transcript.text, /transcript: not available: this child runs with no-session/);
	});

	void it("shows an ended grandchild as exited with its last known facts", async (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: NOW });
		const root = startTopLevel();
		const lead = addMember(root.directory, "lead", root.inbox);
		const pid = deadPid();
		const crashed = addMember(root.directory, "crashed", lead.inbox, { pid });
		writeChildStateSidecar(crashed.sessionFile, childStateFixture({ pid, turns: 7 }));
		const ended = addMember(root.directory, "ended", lead.inbox, { state: "exited", updatedAt: NOW - 10_000 });
		writeChildStateSidecar(ended.sessionFile, childStateFixture({ pid, state: "exited", since: NOW - 10_000 }));
		const silent = addMember(root.directory, "silent", lead.inbox, { state: "exited" });

		const crashedStatus = (await root.observe({ who: crashed.id })).text;
		assert.match(
			crashedStatus,
			new RegExp(
				`^state: exited \\(process ${pid} ended without recording its exit\\); last known: running tools for 1m 5s$`,
				"m",
			),
		);
		assert.match(crashedStatus, /turns 7/);
		assert.match((await root.observe({ who: ended.id })).text, /^state: exited for 10s$/m);
		assert.match(
			(await root.observe({ who: silent.id })).text,
			/^state: exited \(its member record says so\); no last known facts: it wrote no state file$/m,
		);
	});
});

/**
 * root → lead (the observer) → fixer → probe, and root → review → cousin.
 * The observer is a subagent whose main extension runs the status tool.
 */
function coordinatorTree() {
	const directory = join(createTestDir(), "tree");
	const rootInbox = join(createTestDir(), "root.jsonl.inbox");

	writeMemberRecord(directory, {
		id: ROOT_MEMBER_ID,
		name: "root",
		agent: undefined,
		inbox: rootInbox,
		parentInbox: undefined,
		sessionFile: undefined,
		cwd: "/work",
		messageTo: "all",
		messageFrom: "all",
		state: "running",
		pid: process.pid,
		updatedAt: RUN_STARTED,
	});

	const lead = addMember(directory, "lead", rootInbox);
	const review = addMember(directory, "review", rootInbox, { agent: "reviewer" });
	const cousin = addMember(directory, "cousin", review.inbox);
	const fixer = addMember(directory, "fixer", lead.inbox);
	asRunningChild(fixer, "fixer-run");
	const probe = addMember(directory, "probe", fixer.inbox, { agent: "scout" });

	const env = {
		PI_SUBAGENT_SESSION: lead.sessionFile,
		PI_SUBAGENT_PARENT_INBOX: rootInbox,
		PI_SUBAGENT_TREE_DIR: directory,
		PI_SUBAGENT_NAME: "lead",
		PI_SUBAGENT_AGENT: "worker",
	};

	const recorder = new ExtensionRecorder();
	const sessionManager = SessionManager.open(lead.sessionFile);
	const ctx = extensionContext({ mode: "print", hasUI: false, sessionManager });
	registerSubagentStatusTool(recorder.api, () => true, env);
	recorder.emit(sessionStartEvent(), ctx);
	recorder.emit({ type: "input", text: "next task", source: "extension" }, ctx);

	const observe = observeWith(recorder, toolContext({ hasUI: false, sessionManager }));

	return { observe, lead, review, cousin, fixer, probe };
}

void describe("a coordinator observes only its own descendants (ADR 0006, Observation; ticket 13)", () => {
	void it("refuses its parent, the top-level session, a sibling and a cousin, naming the rule", async () => {
		const { observe, review, cousin, fixer, probe } = coordinatorTree();
		const canObserve = `You can observe: fixer (worker, id fixer-run, root/lead/fixer), probe (scout, id ${probe.id}, root/lead/fixer/probe).`;

		const rule =
			"is not below you in the tree: a member observes only its own descendants (its children, their children and deeper).";

		for (const [who, described] of [
			["parent", "root (top-level session, id root, root)"],
			["root", "root (top-level session, id root, root)"],
			["review", `review (reviewer, id ${review.id}, root/review)`],
			["root/review/cousin", `cousin (worker, id ${cousin.id}, root/review/cousin)`],
		]) {
			// oxlint-disable-next-line no-await-in-loop -- one call per address, each asserted on its own
			const refused = await observe({ who, detail: "steps" });
			assert.equal(refused.isError, true, who);
			assert.equal(refused.text, `Refused: ${described} ${rule} ${canObserve}`, who);
		}

		assert.equal(
			(await observe({ who: "lead" })).text,
			'Refused: "lead" is you; you observe only the members below you.',
		);
		assert.equal((await observe({ who: fixer.id })).isError, false, "its own child by member id");
		assert.equal((await observe({ who: "root/lead/fixer/probe" })).isError, false, "its grandchild");
	});

	void it("lists only its own descendants", async () => {
		const { observe, probe } = coordinatorTree();
		const lines = (await observe({})).text.split("\n").slice(1);

		assert.deepEqual(lines, [
			"Running descendants (2): your direct children first, then the members below them by tree path:",
			"- fixer [fixer-run] (worker) · root/lead/fixer · state unknown · background",
			`- probe [${probe.id}] (scout) · root/lead/fixer/probe · state unknown`,
		]);
	});
});

void describe("descendants under the observation limits (ADR 0006, Budgets; ticket 13)", () => {
	void it("ends the turn on the third unchanged status of a grandchild", async (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: NOW });
		const { root, fixer } = rootLeadFixer();
		writeChildStateSidecar(fixer.sessionFile, childStateFixture(ACTIVE));
		root.recorder.emit({ type: "agent_start" }, extensionContext());

		assert.equal((await root.observe({ who: "root/lead/fixer" })).isError, false);
		assert.match((await root.observe({ who: "fixer" })).text, /unchanged since/);
		assert.match((await root.observe({ who: "root/lead/fixer" })).text, /unchanged since/);
		const third = await root.observe({ who: fixer.id });

		assert.equal(third.isError, true);
		assert.equal(third.terminate, true);
		assert.match(
			third.text,
			/^fixer \[[0-9a-f]{8}\]: status unchanged since 12:01:05 UTC on 3 calls in this turn\. Stop polling/,
		);
	});

	void it("returns only roster lines, descendants included, once the task's budget is spent", async () => {
		const { root, fixer } = rootLeadFixer();
		chargeObservationBytes(OBSERVATION_TASK_BYTES);

		const { text } = await root.observe({ who: "root/lead/fixer", detail: "steps" });
		assert.match(text, /^Observation budget spent: 32 KiB per task\./m);
		assert.match(text, new RegExp(`^- fixer \\[${fixer.id}\\] \\(worker\\) · root/lead/fixer · state unknown$`, "m"));
	});

	void it("ends the turn on the third unchanged roster, descendants included, once the budget is spent", async (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: NOW });
		const { root, fixer } = rootLeadFixer();
		chargeObservationBytes(OBSERVATION_TASK_BYTES);
		root.recorder.emit({ type: "agent_start" }, extensionContext());

		// Every call returns the same roster once the budget is spent, whatever it names.
		const first = await root.observe({ who: "root/lead/fixer", detail: "steps" });

		assert.match(first.text, new RegExp(`^- fixer \\[${fixer.id}\\] \\(worker\\) · root/lead/fixer`, "m"));
		assert.equal((await root.observe({})).terminate, false);
		assert.equal((await root.observe({ who: "fixer" })).terminate, false);
		const third = await root.observe({});

		assert.equal(third.isError, true);
		assert.equal(third.terminate, true);
		assert.match(
			third.text,
			/^running descendants unchanged since 12:01:05 UTC on 3 calls in this turn\. Stop polling/,
		);
	});

	void it("sends needs-attention alerts only about direct children, never about a grandchild", (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: NOW });
		const { lead, fixer } = rootLeadFixer();

		const stuck = {
			...ACTIVE,
			callStreak: { kind: "same-result" as const, name: "read", args: '{"path":"a"}', count: 5 },
		};

		writeChildStateSidecar(fixer.sessionFile, childStateFixture(stuck));
		const probe = { isProcessAlive: () => true };

		assert.deepEqual(takeDueAttentionAlerts(probe), [], "the grandchild's own parent alerts, not the top level");
		writeChildStateSidecar(lead.sessionFile, childStateFixture(stuck));
		assert.deepEqual(
			takeDueAttentionAlerts(probe).map((alert) => alert.details.name),
			["lead"],
		);
	});
});

void describe("observation without a tree directory (ticket 13)", () => {
	void it("shows the direct children only when messaging is off, as before the tree", async () => {
		const root = startTopLevel({ PI_SUBAGENT_DISABLE_MESSAGING: "1" });
		const lead = { id: "x", name: "lead", inbox: "", sessionFile: join(createTestDir(), "lead.jsonl") };
		asRunningChild(lead, "lead-run");

		const refused = await root.observe({ who: "fixer" });
		assert.equal(refused.text, 'No running subagent matches "fixer". Your running direct children: lead [lead-run].');
		assert.match(
			(await root.observe({})).text,
			/^Running children \(1\):\n- lead \[lead-run\] \(worker\) · state unknown · background$/m,
		);
	});
});
