import { formatMessageRule } from "../../src/agents/message-rule-syntax.ts";
import { completeMessageRules, launchMessageRules } from "../../src/messaging/message-rules.ts";
import { installChildMessaging } from "../../src/messaging/tool/child-messaging.ts";
import {
	UNUSED_ANSWER_WAIT_DECLARATION,
	UNUSED_QUESTION_OUTCOME,
	UNUSED_REPLY_DEADLINE_MS,
} from "../support/question-outcome.ts";
import { afterEach, assert, createTestDir, describe, it, join, mkdirSync, writeFileSync } from "../support/index.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { effectiveAgentsFor } from "../support/agent-catalog.ts";
import { resetSubagentState } from "../support/running-subagents.ts";

function loadCatalog(files: Readonly<Record<string, string>>) {
	const dir = createTestDir();
	const configDir = join(dir, "agent-root");
	mkdirSync(join(configDir, "agents"), { recursive: true });

	for (const [file, frontmatter] of Object.entries(files)) {
		writeFileSync(join(configDir, "agents", `${file}.md`), `---\n${frontmatter}\n---\n\nBody.`);
	}

	process.env.PI_CODING_AGENT_DIR = configDir;

	return effectiveAgentsFor(dir);
}

function loadWorker(frontmatter: string) {
	const catalog = loadCatalog({
		worker: `name: worker\n${frontmatter}`,
		reviewer: "name: reviewer",
		scout: "name: scout",
	});

	return catalog.find((agent) => agent.name === "worker");
}

function rules(frontmatter: string) {
	const worker = loadWorker(frontmatter);

	return {
		to: worker?.messageTo && formatMessageRule(worker.messageTo),
		from: worker?.messageFrom && formatMessageRule(worker.messageFrom),
	};
}

function childTool(frontmatter: string) {
	const recorder = new ExtensionRecorder();
	const childEnv = { PI_SUBAGENT_SESSION: "/s/child.jsonl", PI_SUBAGENT_NAME: "child", PI_SUBAGENT_AGENT: "worker" };
	const { messageTo, messageFrom } = completeMessageRules(launchMessageRules(loadWorker(frontmatter) ?? null));
	const ruleEnv = { PI_SUBAGENT_MESSAGE_TO: messageTo, PI_SUBAGENT_MESSAGE_FROM: messageFrom };
	installChildMessaging(
		recorder.api,
		{ ...childEnv, ...ruleEnv },
		[],
		UNUSED_QUESTION_OUTCOME,
		UNUSED_REPLY_DEADLINE_MS,
		UNUSED_ANSWER_WAIT_DECLARATION,
	);

	return recorder.tools.get("subagent_message");
}

void describe("message-to and message-from fields (ADR 0006, Rules in agent files)", () => {
	afterEach(() => {
		resetSubagentState();
	});

	void it("leaves unset fields unset, which means the default parent, children", () => {
		assert.deepEqual(rules("description: d"), { to: undefined, from: undefined });
	});

	void it("reads both fields with the full grammar, agent names checked against the catalog", () => {
		assert.deepEqual(rules("message-to: parent, siblings:reviewer, -worker\nmessage-from: none"), {
			to: "parent, siblings:reviewer, -worker",
			from: "none",
		});
		assert.deepEqual(rules("message-to: all, -descendants:scout\nmessage-from: -children"), {
			to: "all, -descendants:scout",
			from: "-children",
		});
		assert.deepEqual(rules("message-to: root, ancestors, descendants, children:worker, parent:scout"), {
			to: "root, ancestors, descendants, children:worker, parent:scout",
			from: undefined,
		});
	});

	void it("fails the load on an agent name the catalog does not have, naming the field, the value and the file", () => {
		assert.throws(
			() => loadWorker("message-to: helper"),
			/^Error: message-to: "helper" is neither a selector keyword nor an agent name \(got "helper"\) in .*worker\.md\.$/,
		);
		assert.throws(() => loadWorker("message-from: parent, siblings:helper"), /message-from: "helper" is neither/);
		assert.throws(() => loadWorker("message-from: -Reviewer"), /message-from: "Reviewer" is neither/);
		assert.throws(() => loadWorker("message-to: parnet"), /message-to: "parnet" is neither/);
	});

	void it("accepts the name of a disabled agent, which still has an agent file", () => {
		const catalog = loadCatalog({
			worker: "name: worker\nmessage-from: parent, reviewer",
			reviewer: "name: reviewer\nenabled: false",
		});

		assert.deepEqual(
			catalog.map((agent) => agent.name),
			["worker"],
		);
	});

	void it("fails the load on the malformed values the truth table lists", () => {
		for (const [frontmatter, reason] of [
			["message-to: none, parent", /^Error: message-to: none stands alone.* \(got "none, parent"\) in .*worker\.md\.$/],
			["message-to:", /message-to: the value is empty/],
			["message-from:   ", /message-from: the value is empty/],
			["message-to: parent,,children", /message-to: the value has an empty entry/],
			["message-to: root:worker", /message-to: "root" is not a relation/],
			["message-from: children:", /message-from: "children:" names no agent/],
		] as const) {
			assert.throws(() => loadWorker(frontmatter), reason, frontmatter);
		}
	});

	void it("fails the load on an unknown key that starts with message or observ", () => {
		for (const key of ["message_to", "Message-To", "messageFrom", "message", "observe", "observable-by", "Observ"]) {
			assert.throws(
				() => loadWorker(`${key}: parent`),
				new RegExp(
					`^Error: Unknown frontmatter key "${key}" in .*worker\\.md: keys starting with "message" or "observ" are reserved`,
				),
				key,
			);
		}

		assert.ok(loadWorker("env: |\n  message_level=debug"));
	});

	void it("reads a messaging field with whitespace before the colon like any other spelling of it", () => {
		assert.deepEqual(rules("message-to : none\nmessage-from\t:\tparent, reviewer"), {
			to: "none",
			from: "parent, reviewer",
		});
		assert.deepEqual(rules("message-to :parent"), { to: "parent", from: undefined });

		assert.deepEqual(completeMessageRules(launchMessageRules(loadWorker("message-to : none") ?? null)), {
			messageTo: "none",
			messageFrom: "parent, children",
		});
	});

	void it("fails the load on an empty or whitespace-only value or entry, with or without whitespace before the colon", () => {
		for (const [frontmatter, reason] of [
			["message-from : ", /^Error: message-from: the value is empty.* \(got ""\) in .*worker\.md\.$/],
			["message-to :", /message-to: the value is empty/],
			["message-to:\t", /message-to: the value is empty/],
			["message-to\t:\t \t", /message-to: the value is empty/],
			["message-to: parent, ,children", /message-to: the value has an empty entry/],
			["message-from : parent,\t,children", /message-from: the value has an empty entry/],
			["message-to : none, parent", /message-to: none stands alone/],
		] as const) {
			assert.throws(() => loadWorker(frontmatter), reason, frontmatter);
		}
	});

	void it("fails the load when a messaging field is set more than once", () => {
		for (const [frontmatter, key] of [
			["message-to: parent\nmessage-to: none, parent", "message-to"],
			["message-to: parent\nmessage-to: parent", "message-to"],
			["message-to: none\nmessage-to : all", "message-to"],
			["message-from : parent\nmessage-from: children", "message-from"],
		] as const) {
			assert.throws(
				() => loadWorker(frontmatter),
				new RegExp(`^Error: ${key}: the field is set more than once; keep one ${key} line .* in .*worker\\.md\\.$`),
				frontmatter,
			);
		}
	});

	void it("fails the load on an unknown message or observ key with whitespace before the colon", () => {
		for (const [line, key] of [
			["message_to : parent", "message_to"],
			["Message-To\t: parent", "Message-To"],
			["observe :parent", "observe"],
			["message -to: parent", "message -to"],
		] as const) {
			assert.throws(
				() => loadWorker(line),
				new RegExp(
					`^Error: Unknown frontmatter key "${key}" in .*worker\\.md: keys starting with "message" or "observ" are reserved`,
				),
				line,
			);
		}
	});

	void it("reads a messaging field whose key is in single or double quotes like the bare key", () => {
		assert.deepEqual(rules(`"message-to": none\n'message-from' : parent, reviewer`), {
			to: "none",
			from: "parent, reviewer",
		});
		assert.deepEqual(rules(`'message-to':siblings:reviewer`), { to: "siblings:reviewer", from: undefined });

		assert.ok(childTool("description: d"), "a child with the default rule has the tool");
		assert.equal(childTool(`"message-to": none`), undefined);
		assert.equal(childTool(`'message-to' : none`), undefined);
	});

	void it("validates the value of a quoted messaging key and fails the load on a quoted duplicate", () => {
		assert.throws(
			() => loadWorker(`"message-from": `),
			/^Error: message-from: the value is empty.* in .*worker\.md\.$/,
		);
		assert.throws(() => loadWorker(`'message-to': none, parent`), /message-to: none stands alone/);

		for (const [frontmatter, key] of [
			[`message-to: all\n"message-to": none`, "message-to"],
			[`'message-from': parent\nmessage-from: children`, "message-from"],
			[`"message-to": parent\n'message-to': parent`, "message-to"],
		] as const) {
			assert.throws(
				() => loadWorker(frontmatter),
				new RegExp(`^Error: ${key}: the field is set more than once; keep one ${key} line .* in .*worker\\.md\\.$`),
				frontmatter,
			);
		}
	});

	void it("fails the load on a quoted unknown message or observ key", () => {
		for (const [line, key] of [
			[`"observ-x": parent`, "observ-x"],
			[`'observe': parent`, "observe"],
			[`"message_to": parent`, "message_to"],
			[`'Message-From' : parent`, "Message-From"],
		] as const) {
			assert.throws(
				() => loadWorker(line),
				new RegExp(
					`^Error: Unknown frontmatter key "${key}" in .*worker\\.md: keys starting with "message" or "observ" are reserved`,
				),
				line,
			);
		}
	});

	void it("fails the load on a quoted unknown message or observ key that contains a colon", () => {
		for (const [line, key] of [
			[`"message:to": none`, "message:to"],
			[`'observ:x': parent`, "observ:x"],
			[`"Message-From:all" : parent`, "Message-From:all"],
		] as const) {
			assert.throws(
				() => loadWorker(line),
				new RegExp(
					`^Error: Unknown frontmatter key "${key}" in .*worker\\.md: keys starting with "message" or "observ" are reserved`,
				),
				line,
			);
		}

		assert.ok(
			loadWorker(`"note:message": x`),
			"a quoted key that does not start with message or observ is not reserved",
		);
	});

	void it("keeps a colon in the value after a quoted messaging key", () => {
		assert.deepEqual(rules(`"message-to": siblings:worker\n'message-from' :parent, children:scout`), {
			to: "siblings:worker",
			from: "parent, children:scout",
		});
		assert.equal(childTool(`"message-to" :none`), undefined);
	});

	void it("fails the load of an agent named like a selector keyword", () => {
		for (const keyword of ["all", "none", "parent", "children", "siblings", "ancestors", "descendants", "root"]) {
			assert.throws(
				() => loadCatalog({ [keyword]: "description: d" }),
				new RegExp(`^Error: The agent name "${keyword}" in .*${keyword}\\.md is a message selector keyword`),
				keyword,
			);
		}
	});
});
