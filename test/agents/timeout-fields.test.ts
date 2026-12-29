import {
	afterEach,
	assert,
	createTestDir,
	describe,
	it,
	join,
	loadAgentDefaultsForTest,
	mkdirSync,
	writeFileSync,
} from "../support/index.ts";
import * as fc from "fast-check";
import { resetSubagentState } from "../support/running-subagents.ts";

function loadDefinition(frontmatter: string) {
	const dir = createTestDir();
	const configDir = join(dir, "agent-root");
	mkdirSync(join(configDir, "agents"), { recursive: true });
	writeFileSync(join(configDir, "agents", "tester.md"), `---\nname: tester\n${frontmatter}\n---\n\nTester body.`);
	process.env.PI_CODING_AGENT_DIR = configDir;

	return loadAgentDefaultsForTest("tester");
}

void describe("timeout agent fields", () => {
	afterEach(() => {
		resetSubagentState();
	});

	void it("leaves both budgets unset when the agent configures neither", () => {
		const defs = loadDefinition("model: provider/model");
		assert.equal(defs?.timeout, undefined);
		assert.equal(defs?.idleTimeout, undefined);
	});

	void it("reads each budget independently, in whole seconds", () => {
		assert.equal(loadDefinition("timeout: 900")?.timeout, 900);
		assert.equal(loadDefinition("timeout: 900")?.idleTimeout, undefined);
		assert.equal(loadDefinition("idle-timeout: 180")?.idleTimeout, 180);
		assert.equal(loadDefinition("idle-timeout: 180")?.timeout, undefined);
		const both = loadDefinition("timeout: 900\nidle-timeout: 180");
		assert.equal(both?.timeout, 900);
		assert.equal(both?.idleTimeout, 180);
	});

	void it("rejects a malformed budget instead of silently running unbounded", () => {
		for (const bad of ["0", "-30", "30s", "5m", "1.5", "", "none"]) {
			assert.throws(() => loadDefinition(`timeout: ${bad}`), /timeout must be a positive safe integer/);
			assert.throws(() => loadDefinition(`idle-timeout: ${bad}`), /idle-timeout must be a positive safe integer/);
		}
	});

	void it("reads idle-alert as whole seconds or off, beside idle-timeout", () => {
		assert.equal(loadDefinition("idle-alert: 300")?.idleAlert, 300);
		assert.equal(loadDefinition("idle-alert: off")?.idleAlert, 0, "off is kept, so it wins over the parent's variable");
		assert.equal(loadDefinition("model: provider/model")?.idleAlert, undefined);

		for (const bad of ["0", "-30", "30s", "5m", "1.5", "", "none", "Off"]) {
			assert.throws(() => loadDefinition(`idle-alert: ${bad}`), /idle-alert must be a positive safe integer or "off"/);
		}
	});

	void it("reads any idle-alert value as positive whole seconds or off, and fails the load on anything else", () => {
		fc.assert(
			fc.property(fc.oneof(fc.constant(0), fc.nat({ max: 10_000_000 })), (seconds) => {
				if (seconds > 0) assert.equal(loadDefinition(`idle-alert: ${seconds}`)?.idleAlert, seconds);
				else assert.throws(() => loadDefinition(`idle-alert: ${seconds}`), /idle-alert must be/);
			}),
			{ numRuns: 40 },
		);
		fc.assert(
			fc.property(
				fc
					.oneof(fc.string({ minLength: 1 }), fc.constantFrom("OFF", "Off", "1.5", "10m", "1e3", "0x10", "12abc", "+5"))
					.filter((raw) => !/^\d+$/.test(raw.trim()) && raw.trim() !== "off" && !/[\n\r-]/.test(raw)),
				(raw) => {
					assert.throws(() => loadDefinition(`idle-alert: ${raw}`), /idle-alert must be/);
				},
			),
			{ numRuns: 40 },
		);
	});

	void it("keeps the warn threshold raw for launch policy to resolve", () => {
		assert.equal(loadDefinition("timeout-warn-threshold: 80%")?.timeoutWarnThreshold, "80%");
		assert.equal(loadDefinition("timeout-warn-threshold: true")?.timeoutWarnThreshold, "true");
		assert.equal(loadDefinition("model: provider/model")?.timeoutWarnThreshold, undefined);
	});

	void it("rejects a malformed warn threshold, naming the file, the field and the value", () => {
		for (const bad of ["0%", "100%", "-5", "eighty", "80 percent", "off", ""]) {
			assert.throws(
				() => loadDefinition(`timeout: 900\ntimeout-warn-threshold: ${bad}`),
				(error: Error) => {
					assert.match(error.message, /tester\.md/);
					assert.match(error.message, /timeout-warn-threshold must be "true", "false" or a percentage from 1% to 99%/);
					assert.ok(error.message.includes(JSON.stringify(bad)), error.message);

					return true;
				},
			);
		}
	});

	void it("reads on-timeout only for the two policies it defines", () => {
		assert.equal(loadDefinition("on-timeout: block-resume")?.onTimeout, "block-resume");
		assert.equal(loadDefinition("on-timeout: report")?.onTimeout, "report");
		assert.equal(loadDefinition("model: provider/model")?.onTimeout, undefined);
	});

	void it("rejects an unrecognised on-timeout instead of taking the permissive default", () => {
		for (const bad of ["kill-parent", "block", "true", ""]) {
			assert.throws(() => loadDefinition(`on-timeout: ${bad}`), /on-timeout must be "report" or "block-resume"/);
		}
	});
});
