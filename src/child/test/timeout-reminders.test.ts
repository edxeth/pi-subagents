import { formatTimeoutWarning } from "../../child-run/timeout/timeout-messages.ts";
import { installSubagentTimeoutReminders, TIME_BUDGET_SECTION } from "../timeout-reminders.ts";
import {
	parsePositiveInteger,
	parseTimeoutWarnThreshold,
	PI_SUBAGENT_IDLE_TIMEOUT,
	PI_SUBAGENT_TIMEOUT,
	PI_SUBAGENT_TIMEOUT_STARTED_AT,
	PI_SUBAGENT_TIMEOUT_WRAP_UP,
	PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD,
} from "../../launch-contract/child-launch-env.ts";
import { afterEach, assert, describe, it } from "../../../test/support/index.ts";
import { extensionContext } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";
import {
	beforeAgentStartEvent,
	legacyBeforeAgentStartEvent,
	toolCallEvent,
} from "../../../test/support/extension-events.ts";

const TIMEOUT_ENV = [
	PI_SUBAGENT_TIMEOUT,
	PI_SUBAGENT_IDLE_TIMEOUT,
	PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD,
	PI_SUBAGENT_TIMEOUT_STARTED_AT,
	PI_SUBAGENT_TIMEOUT_WRAP_UP,
] as const;

const PAST_THE_BUDGET_MS = 3000;

function clearTimeoutEnv() {
	for (const name of TIMEOUT_ENV) delete process.env[name];
}

void describe("timeout warn threshold parsing", () => {
	void it("is off unless the agent opted in", () => {
		assert.equal(parseTimeoutWarnThreshold(undefined), null);
		assert.equal(parseTimeoutWarnThreshold(""), null);
		assert.equal(parseTimeoutWarnThreshold("   "), null);
		assert.equal(parseTimeoutWarnThreshold("false"), null);
		assert.equal(parseTimeoutWarnThreshold("off"), null);
	});

	void it("takes 80% for the bare true sentinel", () => {
		assert.equal(parseTimeoutWarnThreshold("true"), 80);
		assert.equal(parseTimeoutWarnThreshold("TRUE"), 80);
	});

	void it("accepts whole percentages from 1 to 99, with or without the sign", () => {
		assert.equal(parseTimeoutWarnThreshold("1"), 1);
		assert.equal(parseTimeoutWarnThreshold("50%"), 50);
		assert.equal(parseTimeoutWarnThreshold("99%"), 99);
	});

	void it("rounds decimals down", () => {
		assert.equal(parseTimeoutWarnThreshold("80.9%"), 80);
		assert.equal(parseTimeoutWarnThreshold("1.99"), 1);
	});

	void it("turns anything else off rather than guessing", () => {
		for (const bad of ["0", "0.4%", "100", "100%", "-20%", "eighty", "80 percent", "8 0"]) {
			assert.equal(parseTimeoutWarnThreshold(bad), null, `expected ${bad} to disable the warning`);
		}
	});
});

void describe("timeout budget env parsing", () => {
	void it("reads only whole positive seconds", () => {
		assert.equal(parsePositiveInteger("30"), 30);
		assert.equal(parsePositiveInteger(" 30 "), 30);
		assert.equal(parsePositiveInteger("0"), null);
		assert.equal(parsePositiveInteger("-1"), null);
		assert.equal(parsePositiveInteger("30s"), null);
		assert.equal(parsePositiveInteger(""), null);
		assert.equal(parsePositiveInteger(undefined), null);
	});
});

void describe("timeout warning text", () => {
	void it("states time spent and time left for the wall clock", () => {
		const text = formatTimeoutWarning("timeout", 900, 720);
		assert.match(text, /Time limit: you have been running for 720s, and your limit is 900s/);
		assert.match(text, /About 180s remain/);
		assert.match(text, /process restart.*does not reset/i);
		assert.match(text, /conversation inherited or forked.*consumed zero seconds/i);
		assert.match(text, /elapsed and remaining values.*authoritative/i);
		assert.match(text, /Report your result now, even if it is incomplete/);
		assert.match(text, /the system stops you/);
	});

	void it("states time spent and time left for the idle budget", () => {
		const text = formatTimeoutWarning("idle-timeout", 300, 240);
		assert.match(text, /Idle limit: you have produced no output for 240s, and your limit is 300s without output/);
		assert.match(text, /Output means a message from you or a completed tool result/);
		assert.match(text, /long tool call counts as silence/i);
		assert.match(text, /About 60s remain/);
	});

	void it("never promises negative time on a late timer", () => {
		assert.match(formatTimeoutWarning("timeout", 60, 75), /About 0s remain/);
	});
});

void describe("timeout reminder installation", () => {
	afterEach(clearTimeoutEnv);

	void it("stays inert when the agent set no warn threshold", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
		clearTimeoutEnv();
		process.env[PI_SUBAGENT_TIMEOUT] = "1";
		const recorder = new ExtensionRecorder();
		installSubagentTimeoutReminders(recorder.api);
		t.mock.timers.tick(PAST_THE_BUDGET_MS);
		assert.deepEqual(recorder.sentUserMessages, []);
		assert.equal(recorder.handlers.size, 0);
	});

	void it("stays inert when a threshold is set but no budget is", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
		clearTimeoutEnv();
		process.env[PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD] = "80%";
		const recorder = new ExtensionRecorder();
		installSubagentTimeoutReminders(recorder.api);
		t.mock.timers.tick(PAST_THE_BUDGET_MS);
		assert.deepEqual(recorder.sentUserMessages, []);
	});

	void it("injects an authoritative launch-time budget contract from the parent's clock", async () => {
		clearTimeoutEnv();
		process.env[PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD] = "50%";
		process.env[PI_SUBAGENT_TIMEOUT] = "2";
		const startedAt = Date.now() - 900;
		process.env[PI_SUBAGENT_TIMEOUT_STARTED_AT] = String(startedAt);
		const recorder = new ExtensionRecorder();
		installSubagentTimeoutReminders(recorder.api);
		const event = beforeAgentStartEvent("base");

		const results = await recorder.emitAndCollect(event, extensionContext());
		assert.deepEqual(results, [undefined], "Pi renders the contract; the prompt is not forced");
		const contract = event.systemPromptOptions.sections[TIME_BUDGET_SECTION];
		assert.ok(contract, "the child must know its clock before it starts work");
		assert.match(contract, new RegExp(new Date(startedAt).toISOString().slice(0, 19)));
		assert.match(contract, /process restart.*will not reset/i);
		assert.match(contract, /conversation inherited or forked.*consumed zero seconds/i);
		assert.match(contract, /parent runtime will interrupt.*50%/i);
		assert.doesNotMatch(contract, /wrap-up mode is active/);
		assert.deepEqual(recorder.sentUserMessages, []);
	});

	for (const [label, env, expected, absent] of [
		[
			"a whole-run budget",
			{ [PI_SUBAGENT_TIMEOUT]: "100" },
			[
				"The whole-run limit is 100s.",
				"interrupt active work at 50% (2026-01-01T00:00:50.000Z)",
				"hard-stop this invocation at 2026-01-01T00:01:40.000Z.",
			],
			/no-output limit/,
		],
		[
			"an idle budget",
			{ [PI_SUBAGENT_IDLE_TIMEOUT]: "30" },
			["The no-output limit is 30s.", "interrupt active work at 50% of any quiet interval."],
			/whole-run limit|hard-stop/,
		],
	] as const) {
		void it(`states ${label} with its warning and stop times in the launch contract`, async () => {
			clearTimeoutEnv();
			process.env[PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD] = "50%";
			process.env[PI_SUBAGENT_TIMEOUT_STARTED_AT] = String(Date.UTC(2026, 0, 1));

			for (const [key, value] of Object.entries(env)) process.env[key] = value;
			const recorder = new ExtensionRecorder();
			installSubagentTimeoutReminders(recorder.api);
			const event = beforeAgentStartEvent("base");

			await recorder.emitAndCollect(event, extensionContext());
			const contract = event.systemPromptOptions.sections[TIME_BUDGET_SECTION];
			assert.ok(contract, "the child must know its clock before it starts work");
			assert.match(contract, /clock started at 2026-01-01T00:00:00\.000Z/);

			for (const sentence of expected) assert.ok(contract.includes(sentence), `missing: ${sentence}`);
			assert.doesNotMatch(contract, absent);
		});
	}

	void it("appends the contract to a pre-assembled Pi < 0.86 prompt", async () => {
		clearTimeoutEnv();
		process.env[PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD] = "50%";
		process.env[PI_SUBAGENT_TIMEOUT] = "2";
		process.env[PI_SUBAGENT_TIMEOUT_WRAP_UP] = "1";
		const recorder = new ExtensionRecorder();
		installSubagentTimeoutReminders(recorder.api);

		const results = await recorder.emitAndCollect(legacyBeforeAgentStartEvent("base"), extensionContext());
		const result = results.at(-1);
		const prompt = result && "systemPrompt" in result ? result.systemPrompt : undefined;
		assert.match(prompt ?? "", /^base\n\nTime-budget contract for this child sub-agent invocation:/);
		assert.match(prompt ?? "", /\n\nTime-limit wrap-up mode is active\. .*return the best final report now\.$/);
	});

	void it("does not rely on a child timer to deliver the warning", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
		clearTimeoutEnv();
		process.env[PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD] = "50%";
		process.env[PI_SUBAGENT_IDLE_TIMEOUT] = "1";
		const recorder = new ExtensionRecorder();
		installSubagentTimeoutReminders(recorder.api);

		t.mock.timers.tick(PAST_THE_BUDGET_MS);
		assert.deepEqual(recorder.sentUserMessages, [], "the parent-owned deadline must not be blocked by this event loop");
	});

	void it("blocks new tools in a forced wrap-up continuation", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
		clearTimeoutEnv();
		process.env[PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD] = "50%";
		process.env[PI_SUBAGENT_TIMEOUT] = "1";
		process.env[PI_SUBAGENT_TIMEOUT_WRAP_UP] = "1";
		const recorder = new ExtensionRecorder();
		installSubagentTimeoutReminders(recorder.api);

		const results = await recorder.emitAndCollect(toolCallEvent("bash", {}), extensionContext());
		const result = results.at(-1);
		assert.ok(result, "wrap-up mode must install a tool gate");
		assert.deepEqual(
			{ block: "block" in result ? result.block : undefined, reason: "reason" in result ? result.reason : undefined },
			{ block: true, reason: "Time-limit wrap-up mode only allows the final report; do not start or retry tools." },
		);
		t.mock.timers.tick(PAST_THE_BUDGET_MS);
		assert.deepEqual(recorder.sentUserMessages, [], "a restarted wrap-up must not queue another warning");
	});
});
