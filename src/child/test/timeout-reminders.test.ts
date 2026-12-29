import { installSubagentTimeoutReminders, TIME_BUDGET_SECTION } from "../timeout-reminders.ts";
import {
	parsePositiveInteger,
	parseTimeoutWarnThreshold,
	PI_SUBAGENT_IDLE_TIMEOUT,
	PI_SUBAGENT_TIMEOUT,
	PI_SUBAGENT_TIMEOUT_STARTED_AT,
	PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD,
} from "../../launch-contract/child-launch-env.ts";
import { getVerifierAttemptSidecarPath } from "../../session/verifier-attempt-marker.ts";
import { afterEach, assert, createTestDir, describe, it, join, writeFileSync } from "../../../test/support/index.ts";
import { extensionContext } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";
import { beforeAgentStartEvent, legacyBeforeAgentStartEvent } from "../../../test/support/extension-events.ts";

const TIMEOUT_ENV = [
	PI_SUBAGENT_TIMEOUT,
	PI_SUBAGENT_IDLE_TIMEOUT,
	PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD,
	PI_SUBAGENT_TIMEOUT_STARTED_AT,
	"PI_SUBAGENT_SESSION",
] as const;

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

async function promptOf(env: Record<string, string>) {
	clearTimeoutEnv();
	Object.assign(process.env, env);
	const recorder = new ExtensionRecorder();

	installSubagentTimeoutReminders(recorder.api);
	const event = beforeAgentStartEvent("base");

	await recorder.emitAndCollect(event, extensionContext());

	return event.systemPromptOptions.sections[TIME_BUDGET_SECTION];
}

void describe("the time limits in a subagent's prompt", () => {
	afterEach(clearTimeoutEnv);

	void it("says nothing without a limit, and nothing to a verifier attempt, which ignores limits", async () => {
		assert.equal(await promptOf({ [PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD]: "80" }), undefined);
		const sessionFile = join(createTestDir(), "attempt.jsonl");

		writeFileSync(getVerifierAttemptSidecarPath(sessionFile), "{}");
		assert.equal(await promptOf({ [PI_SUBAGENT_TIMEOUT]: "100", PI_SUBAGENT_SESSION: sessionFile }), undefined);
	});

	void it("names the end of the whole run and the start of the report phase from the parent's clock, also without a warning", async () => {
		const text = await promptOf({
			[PI_SUBAGENT_TIMEOUT]: "100",
			[PI_SUBAGENT_TIMEOUT_STARTED_AT]: String(Date.UTC(2026, 0, 1)),
		});

		assert.match(text ?? "", /from 2026-01-01T00:00:00\.000Z to 2026-01-01T00:01:40\.000Z/);
		assert.match(text ?? "", /Every tool works until the report phase starts at 2026-01-01T00:01:20\.000Z/);
		assert.doesNotMatch(text ?? "", /Without activity|restart/);
	});

	void it("says what happens at the idle limit", async () => {
		const text = await promptOf({ [PI_SUBAGENT_IDLE_TIMEOUT]: "30" });

		assert.match(text ?? "", /Without activity: 30s/);
		assert.match(text ?? "", /does not end you\. It moves a silent bash command to a background job/);
		assert.doesNotMatch(text ?? "", /Whole run/);
	});

	void it("appends the limits to a pre-assembled Pi < 0.86 prompt", async () => {
		clearTimeoutEnv();
		process.env[PI_SUBAGENT_TIMEOUT] = "100";
		const recorder = new ExtensionRecorder();

		installSubagentTimeoutReminders(recorder.api);
		const results = await recorder.emitAndCollect(legacyBeforeAgentStartEvent("base"), extensionContext());
		const result = results.at(-1);

		assert.match(
			result && "systemPrompt" in result ? (result.systemPrompt ?? "") : "",
			/^base\n\nTime limits of this run:/,
		);
	});
});
