import { getAgentListEntries, renderAgentListSection } from "../agent-list.ts";
import { getEffectiveAgentDefinitions } from "../definitions.ts";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	it,
	join,
	mkdirSync,
	writeFileSync,
} from "../../../test/support/index.ts";
import { resetSubagentStateForTest } from "../../../test/support/project.ts";

function writeLimitedAgent(dir: string, frontmatter: string) {
	const configDir = join(dir, "agent-root");
	const agentsDir = join(configDir, "agents");
	mkdirSync(agentsDir, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = configDir;
	writeFileSync(
		join(agentsDir, "limited.md"),
		`---\nname: limited\ndescription: Limited worker\n${frontmatter}\n---\n\nLimited body.`,
	);
}

function resolveSessionMode(agent: ReturnType<typeof getEffectiveAgentDefinitions>[number]) {
	return agent.sessionMode ?? "lineage-only";
}

function listEntries(dir: string) {
	return getAgentListEntries(dir, null, resolveSessionMode, {
		callerAgent: null,
		callerSpawnable: true,
		callerHasUI: false,
	}).entries;
}

void describe("roster limit fields", () => {
	afterEach(() => resetSubagentStateForTest());

	void it("renders limit lines and handling rules when the fields are set", () => {
		const dir = createTestDir();
		writeLimitedAgent(
			dir,
			"timeout: 900\nidle-timeout: 180\ncontext-warn-threshold: 80%\ncontext-warn-step: 5%\nreport-context-usage: false",
		);
		const entry = listEntries(dir)[0];
		assert.equal(entry?.timeout, 900);
		assert.equal(entry?.idleTimeout, 180);
		assert.equal(entry?.contextWarnThreshold, "80%");
		assert.equal(entry?.reportContextUsage, false);

		const reminder = renderAgentListSection(listEntries(dir));
		assert.match(reminder, /^ {2}limits: timeout 15m, idle-timeout 3m, context-warn 80%, report-context-usage false$/m);
		assert.match(reminder, /timeout stops the subagent when its whole run reaches that time/);
		assert.match(reminder, /idle-timeout stops it after that long without output of its own/);
		assert.match(reminder, /context-warn makes it wrap up and report at that share of its context window/);
		assert.match(reminder, /never resume a subagent that stopped this way: start a new one for the unfinished work/);
		assert.match(
			reminder,
			/report-context-usage false hides the token counts in its result but still reports an early stop/,
		);
	});

	void it("omits limit lines and handling rules when no agent sets them", () => {
		const dir = createTestDir();
		writeLimitedAgent(dir, "model: provider/model");
		const reminder = renderAgentListSection(listEntries(dir));
		assert.doesNotMatch(reminder, /limits/);
		assert.doesNotMatch(reminder, /timeout/);
		assert.doesNotMatch(reminder, /context-warn/);
		assert.doesNotMatch(reminder, /report-context-usage/);
		assert.doesNotMatch(reminder, /partial work/);
	});

	void it("does not render report-context-usage when true or absent", () => {
		const dir = createTestDir();
		writeLimitedAgent(dir, "report-context-usage: true");
		const reminder = renderAgentListSection(listEntries(dir));
		assert.doesNotMatch(reminder, /report-context-usage/);
		assert.doesNotMatch(reminder, /partial work/);
	});

	void it("skips a context-warn threshold that launch policy would disable", () => {
		const dir = createTestDir();
		writeLimitedAgent(dir, "timeout: 60\ncontext-warn-threshold: banana");
		const reminder = renderAgentListSection(listEntries(dir));
		assert.doesNotMatch(reminder, /context-warn/);
		assert.match(reminder, /^ {2}limits: timeout 1m$/m);
		assert.match(reminder, /timeout stops the subagent when its whole run reaches that time/);
	});

	void it("skips an explicit context-warn off value", () => {
		const dir = createTestDir();
		writeLimitedAgent(dir, "context-warn-threshold: off");
		const reminder = renderAgentListSection(listEntries(dir));
		assert.doesNotMatch(reminder, /context-warn/);
	});

	void it("normalizes a context-warn threshold written without a percent sign", () => {
		const dir = createTestDir();
		writeLimitedAgent(dir, "context-warn-threshold: 75");
		const reminder = renderAgentListSection(listEntries(dir));
		assert.match(reminder, /context-warn 75%/);
	});

	void it("changes the agent list section when a limit field is edited", () => {
		const dir = createTestDir();
		writeLimitedAgent(dir, "timeout: 900");
		const before = renderAgentListSection(listEntries(dir));
		writeLimitedAgent(dir, "timeout: 60\ncontext-warn-threshold: 70%");
		const after = renderAgentListSection(listEntries(dir));
		assert.notEqual(before, after);
	});

	void it("keeps the agent list section unchanged across raw-equivalent threshold spellings", () => {
		const dir = createTestDir();
		writeLimitedAgent(dir, "context-warn-threshold: 80%");
		const withPercent = renderAgentListSection(listEntries(dir));
		writeLimitedAgent(dir, "context-warn-threshold: 80");
		const withoutPercent = renderAgentListSection(listEntries(dir));
		assert.equal(withPercent, withoutPercent);
	});

	void it("omits a context-warn schedule that collapsed below three stages", () => {
		const dir = createTestDir();
		writeLimitedAgent(dir, "context-warn-threshold: 95%");
		const reminder = renderAgentListSection(listEntries(dir));
		assert.doesNotMatch(reminder, /context-warn/);

		writeLimitedAgent(dir, "context-warn-threshold: 80%\ncontext-warn-step: 10%");
		assert.match(renderAgentListSection(listEntries(dir)), /context-warn 80%/);

		writeLimitedAgent(dir, "context-warn-threshold: 80%\ncontext-warn-step: 20%");
		assert.doesNotMatch(renderAgentListSection(listEntries(dir)), /context-warn/);
	});

	void it("lets an idle-timeout alone drive the time-limit rule", () => {
		const dir = createTestDir();
		writeLimitedAgent(dir, "idle-timeout: 240");
		const reminder = renderAgentListSection(listEntries(dir));
		assert.match(reminder, /^ {2}limits: idle-timeout 4m$/m);
		assert.doesNotMatch(reminder, /(?<!idle-)timeout \d/);
		assert.match(reminder, /idle-timeout stops it after that long/);
		assert.doesNotMatch(reminder, /whole run/);
	});

	void it("tells the parent a steer does not feed the idle clock", () => {
		const dir = createTestDir();
		writeLimitedAgent(dir, "idle-timeout: 240");
		assert.match(renderAgentListSection(listEntries(dir)), /without output of its own/);

		writeLimitedAgent(dir, "timeout: 240");
		assert.doesNotMatch(renderAgentListSection(listEntries(dir)), /output of its own/);
	});

	void it("warns that a forked context-warn agent starts with a partly full window", () => {
		const dir = createTestDir();
		writeLimitedAgent(dir, "session-mode: fork\ncontext-warn-threshold: 80%");
		const reminder = renderAgentListSection(listEntries(dir));
		assert.match(reminder, /already using part of its window/);
		assert.match(reminder, /less room for its own work/);
		assert.doesNotMatch(reminder, /stop early soon after launch/);

		writeLimitedAgent(dir, "context-warn-threshold: 80%");
		assert.doesNotMatch(renderAgentListSection(listEntries(dir)), /already using part of its window/);

		writeLimitedAgent(dir, "session-mode: fork");
		assert.doesNotMatch(renderAgentListSection(listEntries(dir)), /already using part of its window/);
	});

	void it("changes the agent list section when a step-only edit collapses the schedule", () => {
		const dir = createTestDir();
		writeLimitedAgent(dir, "context-warn-threshold: 80%\ncontext-warn-step: 10%");
		const threeStages = renderAgentListSection(listEntries(dir));
		writeLimitedAgent(dir, "context-warn-threshold: 80%\ncontext-warn-step: 20%");
		const collapsed = renderAgentListSection(listEntries(dir));
		assert.notEqual(threeStages, collapsed);
	});
});
