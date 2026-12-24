import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { installMessageReceiver } from "../../src/messaging/message-receiver.ts";
import { openParentInbox } from "../../src/messaging/parent-inbox.ts";
import { runningSubagents } from "../../src/child-run/state.ts";
import { noteChildQuestionShown } from "../../src/messaging/questions/unanswered-child-questions.ts";
import { movingState, NOTE_DELIVERED, unconfirmedState } from "../../src/messaging/receipt-state.ts";
import {
	createLetterId,
	inboxPathForSession,
	listPendingLetters,
	writeLetter,
	writeReceipt,
} from "../../src/messaging/inbox.ts";
import { installChildMessaging } from "../../src/messaging/tool/child-messaging.ts";
import { registerParentMessaging } from "../../src/messaging/tool/parent-messaging.ts";
import { registerSubagentMessageTool } from "../../src/messaging/tool/subagent-message.ts";
import { childFacts, parentFactsFromAgent, TOP_LEVEL_MESSAGE_RULE } from "../../src/messaging/message-rules.ts";
import {
	UNUSED_ANSWER_WAIT_DECLARATION,
	UNUSED_QUESTION_OUTCOME,
	UNUSED_REPLY_DEADLINE_MS,
} from "../support/question-outcome.ts";
import { assert, createTestDir, describe, it } from "../support/index.ts";
import { extensionContext, toolContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { sessionShutdownEvent, sessionStartEvent } from "../support/extension-events.ts";

function textOf(content: string | Array<{ type: string; text?: string }>) {
	return Array.isArray(content) ? content.map((block) => block.text ?? "").join("") : content;
}

const ALLOW_ALL = () => true;

function loadTool(env: NodeJS.ProcessEnv = {}, shouldRegister: (name: string) => boolean = ALLOW_ALL) {
	const recorder = new ExtensionRecorder();
	registerParentMessaging(recorder.api, shouldRegister, env);

	return recorder.tools.get("subagent_message");
}

function loadSessionTool(env: NodeJS.ProcessEnv) {
	const recorder = new ExtensionRecorder();
	registerParentMessaging(recorder.api, ALLOW_ALL, env);

	if (env.PI_SUBAGENT_SESSION) {
		installChildMessaging(
			recorder.api,
			env,
			[],
			UNUSED_QUESTION_OUTCOME,
			UNUSED_REPLY_DEADLINE_MS,
			UNUSED_ANSWER_WAIT_DECLARATION,
		);
	}

	return recorder.tools.get("subagent_message");
}

function parentContext() {
	const dir = createTestDir();
	const sessionManager = SessionManager.create(dir, dir);

	return toolContext({ sessionManager, cwd: "/repo", hasUI: true });
}

function addRunningChild(id: string, name: string, launch: { agent?: string; messageFrom?: string } = {}) {
	const sessionFile = join(createTestDir(), `${id}.jsonl`);
	runningSubagents.set(id, {
		id,
		name,
		agent: launch.agent,
		launchMetadata:
			launch.messageFrom === undefined
				? undefined
				: { version: 1, mode: "background", messageFrom: launch.messageFrom },
		task: "t",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		startTime: 0,
		sessionFile,
	});

	return sessionFile;
}

async function sendsToChild(
	ctx: ReturnType<typeof toolContext>,
	parentInbox = inboxPathForSession(ctx.sessionManager.getSessionFile() ?? ""),
) {
	const tool = loadTool();
	const childSession = addRunningChild("c1", "scout");
	const child = new ExtensionRecorder();
	installMessageReceiver(
		child.api,
		{ PI_SUBAGENT_SESSION: childSession, PI_SUBAGENT_PARENT_INBOX: parentInbox },
		{
			pollIntervalMs: 20,
		},
	);

	const childCtx = extensionContext({
		mode: "print",
		hasUI: false,
		cwd: "/repo",
		isIdle: () => false,
		signal: new AbortController().signal,
	});

	child.emit(sessionStartEvent(), childCtx);
	child.emit({ type: "agent_start" }, childCtx);

	try {
		assert.ok(tool);

		const result = await tool.execute(
			"call-1",
			{ to: "scout", message: "Use the v2 schema.", kind: "request" },
			undefined,
			undefined,
			ctx,
		);

		const [first] = result.content;
		assert.ok(first.type === "text");
		assert.match(first.text, /^Accepted by scout \(working\)\. Message id: m-[0-9a-f]{8}\.$/);
		assert.equal(child.sentMessages.length, 1);
		assert.match(
			textOf(child.sentMessages[0].message.content),
			/^Message m-[0-9a-f]{8} from your parent root \(top-level session\) · request/,
		);
	} finally {
		child.emit(sessionShutdownEvent(), childCtx);
		runningSubagents.delete("c1");
	}
}

function address(name: string, inbox: string) {
	return {
		recipient: { label: name, inbox },
		relation: "child" as const,
		rules: { messageFrom: undefined, receiver: childFacts("worker"), sender: parentFactsFromAgent("") },
		member: { id: `id-${name}`, name, agent: "worker", byName: undefined, path: `root/${name}` },
	};
}

async function sendFrom(env: NodeJS.ProcessEnv, to: string) {
	const tool = loadSessionTool(env);
	assert.ok(tool);

	return tool.execute("call", { to, message: "x" }, undefined, undefined, parentContext());
}

void describe("subagent_message tool (ADR 0006, Topology and the tool)", () => {
	void it("pins the description and parameters, model-only, with no prompt guidelines: the message rules are a prompt section of their own", () => {
		const tool = loadTool();

		assert.ok(tool);
		assert.equal(tool.exposure, "model-only");
		assert.equal(
			tool.description,
			`Send a short message to another agent in your subagent tree. You are root, the top-level session. You can reach: every other member of your tree, when the receiver's message-from allows you. To send one note or request to several running members at once, address a group: "all" or "children". Use it only when the receiver must act before you finish: a change it depends on, a decision you need, or new direction for a child. Your final report stays the main way to report results. Send paths, commits, line ranges and the decision; put anything longer in a file and send its path. No progress updates, acknowledgements or thanks. For a back-and-forth with a background child that can ask you, brief it to ask each step with kind question and wait with subagent_wait_answer; answer with reply_to. A resume per turn restarts it.`,
		);
		assert.equal(tool.promptGuidelines, undefined);
		const schema = JSON.parse(JSON.stringify(tool.parameters));
		assert.deepEqual(schema.required, ["to", "message"]);
		assert.deepEqual(
			schema.properties.kind.anyOf.map((option: { const: string }) => option.const),
			["note", "request", "question", "interrupt", "background"],
		);
	});

	void it("is left to the child extension in a subagent, which registers it with the parent in its reach", () => {
		assert.equal(loadTool({ PI_SUBAGENT_SESSION: "/s/mid.jsonl", PI_SUBAGENT_NAME: "planner" }), undefined);
	});

	void it("is absent when messaging is off, when denied, and when the session cannot launch subagents", () => {
		assert.equal(loadTool({ PI_SUBAGENT_DISABLE_MESSAGING: "1" }), undefined);
		assert.equal(
			loadTool({}, (name) => name !== "subagent_message"),
			undefined,
		);
		assert.equal(
			loadTool({}, (name) => name !== "subagent"),
			undefined,
		);
	});

	void it("sends to a running child and returns the child's receipt", async () => {
		await sendsToChild(parentContext());
	});

	void it("says an interrupt to an idle child was delivered without stopping anything (plan section 4)", async () => {
		const tool = loadTool();
		const ctx = parentContext();
		const childSession = addRunningChild("c1", "scout");
		const child = new ExtensionRecorder();
		const parentInbox = inboxPathForSession(ctx.sessionManager.getSessionFile() ?? "");
		installMessageReceiver(
			child.api,
			{ PI_SUBAGENT_SESSION: childSession, PI_SUBAGENT_PARENT_INBOX: parentInbox },
			{ pollIntervalMs: 20 },
		);
		const childCtx = extensionContext({ mode: "tui", hasUI: true, cwd: "/repo", isIdle: () => true });
		child.emit(sessionStartEvent(), childCtx);

		try {
			assert.ok(tool);

			const result = await tool.execute(
				"call-1",
				{ to: "scout", message: "Check the lint output.", kind: "interrupt" },
				undefined,
				undefined,
				ctx,
			);

			const [first] = result.content;

			assert.ok(first.type === "text");
			assert.match(
				first.text,
				/^Accepted by scout \(idle; this request starts a turn\)\. Message id: m-[0-9a-f]{8}\. Delivered without stopping/,
			);
			assert.deepEqual(
				child.sentMessages.map((sent) => sent.options),
				[{ deliverAs: "steer", triggerTurn: true }],
			);
		} finally {
			child.emit(sessionShutdownEvent(), childCtx);
			runningSubagents.delete("c1");
		}
	});

	void it("says that a background move found nothing to move in an idle child, and that the note starts its turn (plan section 3)", async () => {
		const tool = loadTool();
		const ctx = parentContext();
		const childSession = addRunningChild("c1", "scout");
		const child = new ExtensionRecorder();
		const parentInbox = inboxPathForSession(ctx.sessionManager.getSessionFile() ?? "");
		installMessageReceiver(
			child.api,
			{ PI_SUBAGENT_SESSION: childSession, PI_SUBAGENT_PARENT_INBOX: parentInbox },
			{ pollIntervalMs: 20 },
		);
		const childCtx = extensionContext({ mode: "tui", hasUI: true, cwd: "/repo", isIdle: () => true });
		child.emit(sessionStartEvent(), childCtx);

		try {
			assert.ok(tool);

			const result = await tool.execute(
				"call-1",
				{ to: "scout", message: "Go on with the tests.", kind: "background" },
				undefined,
				undefined,
				ctx,
			);

			assert.match(
				textOf(result.content),
				/^Nothing moved in scout: it was not running a call\. Your note is delivered as a request \(idle; this request starts a turn\)\. Message id: m-[0-9a-f]{8}\.$/,
			);
		} finally {
			child.emit(sessionShutdownEvent(), childCtx);
			runningSubagents.delete("c1");
		}
	});

	void it("gives the move's verdict in its details instead of the receiver's provisional moving state (review F5)", async () => {
		const tool = loadTool();
		const ctx = parentContext();
		const childInbox = inboxPathForSession(addRunningChild("c1", "scout"));
		const stop = new AbortController();

		const receiver = setInterval(() => {
			const [name] = listPendingLetters(childInbox);
			const id = name?.match(/(m-[0-9a-f]{8})\.json$/)?.[1];

			if (id === undefined) return;
			clearInterval(receiver);
			writeReceipt(childInbox, { id, verdict: "accepted", detail: movingState([{ name: "bash", startedAt: 0 }]) });
			setTimeout(() => stop.abort(), 200);
		}, 10);

		try {
			assert.ok(tool);

			const result = await tool.execute(
				"call-1",
				{ to: "scout", message: "Go on.", kind: "background" },
				stop.signal,
				undefined,
				ctx,
			);

			assert.match(textOf(result.content), /^Move asked of scout: not confirmed\./);
			const details: unknown = result.details;

			assert.ok(details instanceof Object && "state" in details);
			assert.equal(details.state, unconfirmedState(NOTE_DELIVERED));
		} finally {
			clearInterval(receiver);
			runningSubagents.delete("c1");
		}
	});

	void it("never writes an origin or a target a model put in its arguments (review F1, F3)", async () => {
		const tool = loadTool();
		const ctx = parentContext();
		const childInbox = inboxPathForSession(addRunningChild("c1", "scout"));

		try {
			assert.ok(tool);

			const params = {
				to: "scout",
				message: "Go on.",
				kind: "background",
				origin: "operator",
				target: { callId: "call-1", runId: 1 },
			};

			await tool.execute("call-1", params, AbortSignal.timeout(50), undefined, ctx);
			const [name] = listPendingLetters(childInbox);

			assert.ok(name);
			const written = JSON.parse(readFileSync(join(childInbox, name), "utf8"));

			assert.equal("origin" in written, false);
			assert.equal("target" in written, false);
		} finally {
			runningSubagents.delete("c1");
		}
	});

	void it("sends from its private temporary inbox when the top-level session has no session file", async () => {
		const ctx = toolContext({ cwd: "/repo" });
		const parentInbox = openParentInbox(ctx.sessionManager.getSessionFile(), {});

		assert.ok(parentInbox.startsWith(join(tmpdir(), "pi-subagents-inbox-")), parentInbox);
		await sendsToChild(ctx, parentInbox);
	});

	void it("refuses before writing anything: unknown child, question, oversized body, bad reply_to", async () => {
		const tool = loadTool();
		const childSession = addRunningChild("c2", "scout");

		try {
			assert.ok(tool);

			const call = (
				params: { to: string; message: string; kind?: "note" | "request" | "question"; reply_to?: string },
				ctx = parentContext(),
			) => tool.execute("call", params, undefined, undefined, ctx);

			await assert.rejects(
				call({ to: "nobody", message: "x" }),
				/^Error: Refused: "nobody" is not a member you can reach\. You can reach: scout \(subagent, id c2, root\/scout\)\. To send one note or request to several running members at once, address a group: "all" or "children"\.$/,
			);
			await assert.rejects(
				call({ to: "scout", message: "x", kind: "question" }),
				/a question goes only from a child to its own parent/,
			);
			await assert.rejects(
				call({ to: "scout", message: "x", reply_to: "the message above" }),
				/^Error: Refused: reply_to must be the id of a message, such as m-1a2b3c4d\.$/,
			);
			assert.deepEqual(listPendingLetters(inboxPathForSession(childSession)), []);
		} finally {
			runningSubagents.delete("c2");
		}
	});
	void it("refuses a fifth unread note or request to one receiver without writing it; a reply to its open question passes", async () => {
		const tool = loadTool();
		assert.ok(tool);
		const childInbox = inboxPathForSession(addRunningChild("c1", "scout"));
		const ctx = parentContext();
		const rootInbox = inboxPathForSession(ctx.sessionManager.getSessionFile() ?? "");
		const root = { inbox: rootInbox, name: "root", agent: "", cwd: "/repo" };

		try {
			for (let index = 0; index < 4; index += 1) {
				writeLetter(childInbox, {
					id: createLetterId(),
					kind: "note",
					body: `Note ${index}`,
					replyTo: undefined,
					sentAt: Date.now() + index,
					from: root,
				});
			}

			for (const kind of ["note", "request"]) {
				// oxlint-disable-next-line no-await-in-loop
				await assert.rejects(
					tool.execute("call", { to: "scout", message: "One more.", kind }, undefined, undefined, ctx),
					/^Error: Refused: scout has not read your last 4 messages; it reads them at its next turn\. Send it nothing more until then, and do not poll: go on with your task, and put what you meant to send in your final report\.$/,
				);
			}

			assert.equal(listPendingLetters(childInbox).length, 4, "a refused message writes no letter");

			const question = createLetterId();

			noteChildQuestionShown({ id: question, kind: "question", from: { inbox: childInbox } }, "child");

			const reply = await tool.execute(
				"call",
				{ to: "scout", message: "Use schema v2.", reply_to: question },
				undefined,
				undefined,
				ctx,
			);

			assert.match(textOf(reply.content), /^Queued for scout: no receipt yet\./);
			assert.equal(listPendingLetters(childInbox).length, 5);
		} finally {
			runningSubagents.delete("c1");
		}
	});

	void it("states the reach of the session's message-to rule, and is absent under message-to: none", () => {
		const child = { PI_SUBAGENT_SESSION: "/s/child.jsonl", PI_SUBAGENT_NAME: "planner", PI_SUBAGENT_AGENT: "worker" };

		assert.match(
			loadSessionTool(child)?.description ?? "",
			/ You can reach: your parent and your children, when the receiver's message-from allows you\. /,
		);
		assert.match(
			loadSessionTool({ ...child, PI_SUBAGENT_MESSAGE_TO: "children:scout, root, -descendants:worker" })?.description ??
				"",
			/ You can reach: your children launched from the scout agent and the top-level session, except your descendants launched from the worker agent, when/,
		);
		assert.match(
			loadSessionTool({ ...child, PI_SUBAGENT_MESSAGE_TO: "-parent" })?.description ?? "",
			/ You can reach: your parent and your children, except your parent, when/,
		);
		assert.equal(loadSessionTool({ ...child, PI_SUBAGENT_MESSAGE_TO: "none" }), undefined);
		assert.ok(
			loadSessionTool(child)?.description.endsWith(
				"For a back-and-forth with a background child that can ask you, brief it to ask each step with kind question and wait with subagent_wait_answer; answer with reply_to. A resume per turn restarts it.",
			),
			"a child that can launch children is told how to talk with one",
		);
		const leaf = new ExtensionRecorder();
		const leafEnv = { ...child, PI_SUBAGENT_PARENT_INBOX: "/s/root.jsonl.inbox" };
		installChildMessaging(
			leaf.api,
			leafEnv,
			["subagent"],
			UNUSED_QUESTION_OUTCOME,
			UNUSED_REPLY_DEADLINE_MS,
			UNUSED_ANSWER_WAIT_DECLARATION,
		);
		assert.match(
			leaf.tools.get("subagent_message")?.description ?? "",
			/No progress updates, acknowledgements or thanks\.$/,
			"a leaf child is not",
		);
		assert.ok(loadSessionTool({ PI_SUBAGENT_MESSAGE_TO: "none" }), "the top-level session's own rules are all");
		assert.throws(
			() => loadSessionTool({ ...child, PI_SUBAGENT_MESSAGE_TO: "parent,," }),
			/PI_SUBAGENT_MESSAGE_TO is not a message rule/,
		);
	});

	void it("advertises only the group addresses its message-to can match, and no rule word a model reads as an address, such as (message-to: all)", () => {
		const child = { PI_SUBAGENT_SESSION: "/s/child.jsonl", PI_SUBAGENT_NAME: "planner", PI_SUBAGENT_AGENT: "worker" };
		const hint = / To send one note or request to several running members at once, address a group: ([^.]+)\. /;

		const groupsOf = (env: NodeJS.ProcessEnv) => hint.exec(loadSessionTool(env)?.description ?? "")?.[1];

		const leafGroups = (messageTo: string) => {
			const leaf = new ExtensionRecorder();
			installChildMessaging(
				leaf.api,
				{ ...child, PI_SUBAGENT_PARENT_INBOX: "/s/root.jsonl.inbox", PI_SUBAGENT_MESSAGE_TO: messageTo },
				["subagent"],
				UNUSED_QUESTION_OUTCOME,
				UNUSED_REPLY_DEADLINE_MS,
				UNUSED_ANSWER_WAIT_DECLARATION,
			);

			return hint.exec(leaf.tools.get("subagent_message")?.description ?? "")?.[1];
		};

		assert.equal(groupsOf({}), '"all" or "children"', "the top-level session");
		assert.equal(groupsOf(child), '"children"', "a child that launches children under the default rule");
		assert.equal(leafGroups("parent, siblings"), '"siblings"');
		assert.equal(leafGroups("parent"), undefined, "message-to: parent matches no group");
		assert.equal(leafGroups("parent, children"), undefined, "a leaf has no children to address");
		assert.equal(
			groupsOf({ ...child, PI_SUBAGENT_MESSAGE_TO: "children:scout, root, -descendants:worker" }),
			'"children:scout"',
		);
		assert.equal(leafGroups("parent, siblings, -siblings"), undefined, "an excluded relation is never advertised");
		assert.equal(leafGroups("all, -siblings"), '"all"');
		assert.equal(leafGroups("worker"), '"siblings:worker" or "ancestors:worker"', "a bare agent rule");
		assert.equal(
			groupsOf({ ...child, PI_SUBAGENT_MESSAGE_TO: "worker" }),
			'"children:worker" or "descendants:worker"',
			"no parent, so no siblings or ancestors",
		);

		for (const env of [{}, child, { ...child, PI_SUBAGENT_MESSAGE_TO: "all, -siblings" }]) {
			assert.doesNotMatch(loadSessionTool(env)?.description ?? "", /\(message-to:/);
		}
	});

	void it("reports a receiver whose send failed, says whether its letter may be written, and still reports the others", async () => {
		const recorder = new ExtensionRecorder();
		const dir = createTestDir();
		const badInbox = join(dir, "bad.inbox");
		writeFileSync(badInbox, "not a directory");

		const good = address("good-one", join(dir, "good.inbox"));
		const late = address("late-one", join(dir, "late.inbox"));
		const bad = address("bad-one", badInbox);

		registerSubagentMessageTool(recorder.api, {
			self: "root",
			launchesChildren: true,
			reachesParent: false,
			sender: { name: "root", agent: "" },
			ownInbox: () => join(dir, "root.inbox"),
			messageTo: TOP_LEVEL_MESSAGE_RULE,
			groups: ["all", "children"],
			ledger: {
				lastNamed: () => new Map(),
				record(member, message) {
					if (member.id === late.member.id && message.verdict !== "refused") throw new Error("ledger disk full");
				},
			},
			resolveAddress: () => ({ refusal: "Refused: single sends are not part of this test." }),
			resolveGroup: () => ({ addresses: [good, bad, late] }),
		});
		const tool = recorder.tools.get("subagent_message");
		assert.ok(tool);

		const result = await tool.execute(
			"call",
			{ to: "children", message: "Stop." },
			AbortSignal.abort(),
			undefined,
			parentContext(),
		);

		const lines = textOf(result.content).split("\n");

		assert.equal(lines[0], '"children" matched 3 running members you can reach; one message each:');
		assert.match(lines[1], /^- good-one \(id id-good-one\): Queued for good-one: no receipt yet\./);
		assert.match(lines[2], /^- bad-one \(id id-bad-one\): Failed before writing: .*ENOTDIR.*\. Nothing was written\.$/);
		assert.equal(
			lines[3],
			"- late-one (id id-late-one): Failed: ledger disk full. The letter may already have been written; check with the receiver before you send it again.",
		);
		const details: unknown = result.details;
		assert.ok(details instanceof Object && "receipts" in details && Array.isArray(details.receipts));
		assert.deepEqual(
			details.receipts.map((receipt: { id: string; verdict: string; possiblyWritten?: boolean }) => [
				receipt.id,
				receipt.verdict,
				receipt.possiblyWritten,
			]),
			[
				["id-good-one", "queued", undefined],
				["id-bad-one", "failed", false],
				["id-late-one", "failed", true],
			],
		);
		assert.equal(listPendingLetters(good.recipient.inbox).length, 1);
		assert.equal(listPendingLetters(late.recipient.inbox).length, 1);
	});

	void it("skips a parent proven gone in a group, also without a tree directory", async () => {
		const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
		const parentInbox = join(createTestDir(), "parent.inbox");

		const child = {
			PI_SUBAGENT_SESSION: join(createTestDir(), "orphan.jsonl"),
			PI_SUBAGENT_NAME: "orphan-worker",
			PI_SUBAGENT_AGENT: "worker",
			PI_SUBAGENT_PARENT_INBOX: parentInbox,
			PI_SUBAGENT_PARENT_AGENT: "",
			PI_SUBAGENT_MESSAGE_TO: "all",
		};

		const toolWith = (parentPid: string) => {
			const recorder = new ExtensionRecorder();
			installChildMessaging(
				recorder.api,
				{ ...child, PI_SUBAGENT_PARENT_PID: parentPid },
				["subagent"],
				UNUSED_QUESTION_OUTCOME,
				UNUSED_REPLY_DEADLINE_MS,
				UNUSED_ANSWER_WAIT_DECLARATION,
			);
			const tool = recorder.tools.get("subagent_message");
			assert.ok(tool);

			return tool;
		};

		await assert.rejects(
			toolWith(dead.stdout).execute(
				"call",
				{ to: "ancestors", message: "x" },
				AbortSignal.abort(),
				undefined,
				parentContext(),
			),
			/^Error: Refused: "ancestors" matches no running member you can reach\. You can reach: nobody\.$/,
		);
		assert.deepEqual(listPendingLetters(parentInbox), [], "nothing reaches a dead parent's inbox");

		const live = await toolWith(String(process.pid)).execute(
			"call",
			{ to: "ancestors", message: "x" },
			AbortSignal.abort(),
			undefined,
			parentContext(),
		);

		assert.match(textOf(live.content), /\n- parent \(id root\): Queued for parent: no receipt yet\./);
		assert.equal(listPendingLetters(parentInbox).length, 1);
	});

	void it("refuses under its own message-to or the child's message-from before writing, and sends when both allow", async () => {
		const scout = addRunningChild("c3", "scout", { agent: "scout", messageFrom: "children" });
		const reviewer = addRunningChild("c4", "rev", { agent: "reviewer", messageFrom: "parent:worker" });
		const child = { PI_SUBAGENT_SESSION: "/s/planner.jsonl", PI_SUBAGENT_NAME: "planner", PI_SUBAGENT_AGENT: "worker" };

		try {
			await assert.rejects(
				sendFrom({ ...child, PI_SUBAGENT_MESSAGE_TO: "parent, children:worker" }, "rev"),
				/^Error: Refused: your message-to rule \(parent, children:worker\) does not allow rev\.$/,
			);
			await assert.rejects(
				sendFrom({}, "scout"),
				/^Error: Refused: the message-from rule of scout \(children\) does not allow you\.$/,
			);
			await assert.rejects(sendFrom({}, "rev"), /the message-from rule of rev \(parent:worker\) does not allow you/);
			assert.deepEqual(listPendingLetters(inboxPathForSession(scout)), []);
			assert.deepEqual(listPendingLetters(inboxPathForSession(reviewer)), []);

			const sent = await sendFrom({ ...child, PI_SUBAGENT_MESSAGE_TO: "children:reviewer" }, "rev");
			const [first] = sent.content;
			assert.ok(first.type === "text");
			assert.match(first.text, /^Queued for rev: no receipt yet\./);
			assert.equal(listPendingLetters(inboxPathForSession(reviewer)).length, 1);
		} finally {
			runningSubagents.delete("c3");
			runningSubagents.delete("c4");
		}
	});
});
