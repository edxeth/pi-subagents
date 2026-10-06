import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

type MetadataOverrides = {
	mode?: string;
	autoExit?: boolean;
	async?: boolean;
	parentClosePolicy?: string;
	agent?: string;
	name?: string;
	cwd?: string;
	env?: string;
	trustProject?: boolean;
	denyTools?: string[] | string;
};

type ResultOverrides = {
	status?: string;
	mode?: string;
	deliveryState?: string;
	async?: boolean;
	autoExit?: boolean;
	parentClosePolicy?: string;
	name?: string;
	sessionFile?: string;
};

type Scenario = {
	name: string;
	childMode: "interactive" | "background";
	autoExit: boolean;
	agentName: string;
	childName: string;
	childWorkspaceName: string;
	childDoneText: string;
};

let validators: {
	parseStrictJsonl: (file: string) => unknown[];
	validateParentOutcome: (scenario: Scenario, toolResult: ParentResult) => string;
	validateChildSession: (
		ctx: { workDir: string },
		scenario: Scenario,
		childSessionFile: string,
	) => { metadata: LaunchMetadata; header: { cwd?: string } | undefined };
};

let dir = "";

const interactiveScenario: Scenario = {
	name: "default",
	childMode: "interactive",
	autoExit: true,
	agentName: "live-herdr-child-default",
	childName: "herdr-t-default",
	childWorkspaceName: "child-workspace-default",
	childDoneText: "LIVE_HERDR_PI_DEFAULT_CHILD_OK",
};

const backgroundScenario: Scenario = {
	name: "bg-auto",
	childMode: "background",
	autoExit: false,
	agentName: "live-herdr-bg-auto",
	childName: "herdr-t-bg-auto",
	childWorkspaceName: "child-workspace-bg-auto",
	childDoneText: "LIVE_HERDR_PI_BG_AUTO_CHILD_OK",
};

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "herdr-validators-"));
	validators = await import(`../scripts/live-test-herdr-validators.mjs?ts=${Date.now()}`);
});

afterEach(() => {
	if (dir) rmSync(dir, { recursive: true, force: true });
	dir = "";
});

function sessionFile(lines: readonly unknown[], name = "child.jsonl"): string {
	const path = join(dir, name);

	writeFileSync(path, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);

	return path;
}

type ParentResult = { details: ResultOverrides };

type LaunchMetadata = {
	mode: string | boolean;
	autoExit: boolean;
	async: boolean;
	parentClosePolicy: string;
	agent: string;
	name: string;
	cwd: string;
	env: string;
	trustProject: boolean;
	denyTools: string[] | string;
};

function launchMetadata(scenario: Scenario, overrides: MetadataOverrides = {}): LaunchMetadata {
	const workDir = join(dir, "work");

	return {
		mode: scenario.childMode,
		autoExit: scenario.childMode === "background" ? true : scenario.autoExit,
		async: false,
		parentClosePolicy: "terminate",
		agent: scenario.agentName,
		name: scenario.childName,
		cwd: join(workDir, scenario.childWorkspaceName),
		env: `LIVE_HERDR_CHILD_ENV=${scenario.name}-env`,
		trustProject: true,
		denyTools: scenario.childMode === "background" ? ["subagent", "caller_ping"] : ["subagent"],
		...overrides,
	};
}

function childSession(scenario: Scenario, overrides: MetadataOverrides = {}): string {
	return sessionFile([
		{ type: "session", cwd: launchMetadata(scenario, overrides).cwd },
		{ type: "custom", customType: "pi-subagents_launch_metadata", data: launchMetadata(scenario, overrides) },
		{
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "text", text: `child finished: ${scenario.childDoneText}` }],
			},
		},
	]);
}

function parentResult(scenario: Scenario, overrides: ResultOverrides = {}) {
	return {
		details: {
			status: "completed",
			mode: scenario.childMode,
			deliveryState: "awaited",
			async: false,
			autoExit: scenario.childMode === "background" ? true : scenario.autoExit,
			parentClosePolicy: "terminate",
			name: scenario.childName,
			sessionFile: childSession(scenario),
			...overrides,
		},
	} satisfies ParentResult;
}

function violation(scenario: Scenario, broken: () => void, message: string): void {
	assert.throws(broken, (error: Error) => error.message === message);
}

void describe("live-test-herdr parent outcome contract", () => {
	void it("accepts a completed blocking parent result for interactive and background scenarios", () => {
		for (const scenario of [interactiveScenario, backgroundScenario]) {
			const result = parentResult(scenario);
			const returnedSessionFile = validators.validateParentOutcome(scenario, result);

			assert.equal(returnedSessionFile, result.details.sessionFile);
		}
	});

	void it("rejects a non-completed or wrong-mode delivery with the exact live-gate message", () => {
		violation(
			interactiveScenario,
			() =>
				validators.validateParentOutcome(interactiveScenario, parentResult(interactiveScenario, { status: "failed" })),
			"Expected completed child status, got failed",
		);
		violation(
			interactiveScenario,
			() =>
				validators.validateParentOutcome(interactiveScenario, parentResult(interactiveScenario, { status: undefined })),
			"Expected completed child status, got missing",
		);
		violation(
			interactiveScenario,
			() =>
				validators.validateParentOutcome(
					interactiveScenario,
					parentResult(interactiveScenario, { mode: "background" }),
				),
			"Expected interactive child mode, got background",
		);
		violation(
			interactiveScenario,
			() =>
				validators.validateParentOutcome(
					interactiveScenario,
					parentResult(interactiveScenario, { deliveryState: "pending" }),
				),
			"Expected awaited delivery, got pending",
		);
	});

	void it("requires blocking delivery with the scenario auto-exit rule applied", () => {
		// Interactive children report the agent file's autoExit setting;
		// background children always report the headless override (true).
		violation(
			interactiveScenario,
			() =>
				validators.validateParentOutcome(
					{ ...interactiveScenario, autoExit: false },
					parentResult({ ...interactiveScenario, autoExit: false }, { autoExit: true }),
				),
			"Expected autoExit=false, got true",
		);
		violation(
			backgroundScenario,
			() => validators.validateParentOutcome(backgroundScenario, parentResult(backgroundScenario, { autoExit: false })),
			"Expected autoExit=true, got false",
		);
		violation(
			interactiveScenario,
			() => validators.validateParentOutcome(interactiveScenario, parentResult(interactiveScenario, { async: true })),
			"Expected blocking child async=false, got true",
		);
		violation(
			interactiveScenario,
			() =>
				validators.validateParentOutcome(
					interactiveScenario,
					parentResult(interactiveScenario, { parentClosePolicy: "keep" }),
				),
			"Expected parentClosePolicy=terminate, got keep",
		);
	});

	void it("checks parent launch identity and the existing session file last", () => {
		violation(
			interactiveScenario,
			() => validators.validateParentOutcome(interactiveScenario, parentResult(interactiveScenario, { name: "other" })),
			"Expected child name herdr-t-default, got other",
		);
		violation(
			interactiveScenario,
			() =>
				validators.validateParentOutcome(
					interactiveScenario,
					parentResult(interactiveScenario, { sessionFile: undefined }),
				),
			"Parent-visible child result missing existing sessionFile",
		);

		const absent = join(dir, "absent.jsonl");

		violation(
			interactiveScenario,
			() =>
				validators.validateParentOutcome(
					interactiveScenario,
					parentResult(interactiveScenario, { sessionFile: absent }),
				),
			"Parent-visible child result missing existing sessionFile",
		);
	});
});

void describe("live-test-herdr child session contract", () => {
	void it("accepts a contract-conformant child session for interactive and background scenarios", () => {
		for (const scenario of [interactiveScenario, backgroundScenario]) {
			const { metadata, header } = validators.validateChildSession(
				{ workDir: join(dir, "work") },
				scenario,
				childSession(scenario),
			);

			assert.equal(metadata.name, scenario.childName);
			assert.equal(header?.cwd, join(dir, "work", scenario.childWorkspaceName));
		}
	});

	void it("accepts an interactive child that does not deny caller_ping", () => {
		const file = childSession(interactiveScenario, { denyTools: ["subagent"] });

		assert.doesNotThrow(() =>
			validators.validateChildSession({ workDir: join(dir, "work") }, interactiveScenario, file),
		);
	});

	void it("rejects missing metadata and every metadata field with the exact live-gate messages", () => {
		const bare = sessionFile([{ type: "session", cwd: "/anywhere" }], "bare.jsonl");

		violation(
			interactiveScenario,
			() => validators.validateChildSession({ workDir: join(dir, "work") }, interactiveScenario, bare),
			`Child session ${bare} missing launch metadata`,
		);

		const workDir = join(dir, "work");

		violation(
			interactiveScenario,
			() =>
				validators.validateChildSession(
					{ workDir },
					interactiveScenario,
					childSession(interactiveScenario, { mode: "background" }),
				),
			"Child metadata mode was background",
		);
		violation(
			interactiveScenario,
			() =>
				validators.validateChildSession(
					{ workDir },
					interactiveScenario,
					childSession(interactiveScenario, { autoExit: false }),
				),
			"Child metadata autoExit was false, expected true",
		);
		violation(
			interactiveScenario,
			() =>
				validators.validateChildSession(
					{ workDir },
					{ ...interactiveScenario, autoExit: false },
					childSession({ ...interactiveScenario, autoExit: false }, { autoExit: true }),
				),
			"Child metadata autoExit was true, expected false",
		);
		violation(
			backgroundScenario,
			() =>
				validators.validateChildSession(
					{ workDir },
					backgroundScenario,
					childSession(backgroundScenario, { autoExit: false }),
				),
			"Child metadata autoExit was false, expected true",
		);
		violation(
			interactiveScenario,
			() =>
				validators.validateChildSession(
					{ workDir },
					interactiveScenario,
					childSession(interactiveScenario, { async: true }),
				),
			"Child metadata async was true",
		);
		violation(
			interactiveScenario,
			() =>
				validators.validateChildSession(
					{ workDir },
					interactiveScenario,
					childSession(interactiveScenario, { parentClosePolicy: "keep" }),
				),
			"Child metadata parentClosePolicy was keep",
		);
		violation(
			interactiveScenario,
			() =>
				validators.validateChildSession(
					{ workDir },
					interactiveScenario,
					childSession(interactiveScenario, { agent: "other" }),
				),
			"Child metadata agent was other",
		);
		violation(
			interactiveScenario,
			() =>
				validators.validateChildSession(
					{ workDir },
					interactiveScenario,
					childSession(interactiveScenario, { name: "other" }),
				),
			"Child metadata name was other",
		);
		violation(
			interactiveScenario,
			() =>
				validators.validateChildSession(
					{ workDir },
					interactiveScenario,
					childSession(interactiveScenario, { cwd: "/nope" }),
				),
			`Child metadata cwd /nope did not match ${join(workDir, interactiveScenario.childWorkspaceName)}`,
		);
		violation(
			interactiveScenario,
			() =>
				validators.validateChildSession(
					{ workDir },
					interactiveScenario,
					childSession(interactiveScenario, { env: "LIVE_HERDR_CHILD_ENV=wrong-env" }),
				),
			"Child metadata env was LIVE_HERDR_CHILD_ENV=wrong-env",
		);
		violation(
			interactiveScenario,
			() =>
				validators.validateChildSession(
					{ workDir },
					interactiveScenario,
					childSession(interactiveScenario, { trustProject: false }),
				),
			"Child metadata trustProject was false",
		);
		violation(
			interactiveScenario,
			() =>
				validators.validateChildSession(
					{ workDir },
					interactiveScenario,
					childSession(interactiveScenario, { denyTools: [] }),
				),
			"Child metadata did not preserve non-spawning deny tools: []",
		);
		violation(
			interactiveScenario,
			() =>
				validators.validateChildSession(
					{ workDir },
					interactiveScenario,
					childSession(interactiveScenario, { denyTools: "subagent" }),
				),
			'Child metadata did not preserve non-spawning deny tools: "subagent"',
		);
	});

	void it("requires the caller_ping denial only for background children", () => {
		const workDir = join(dir, "work");

		violation(
			backgroundScenario,
			() =>
				validators.validateChildSession(
					{ workDir },
					backgroundScenario,
					childSession(backgroundScenario, { denyTools: ["subagent"] }),
				),
			'Background child fixture did not deny caller_ping: ["subagent"]',
		);
	});

	void it("rejects a child session whose assistant text misses the done marker, and a wrong header cwd", () => {
		const workDir = join(dir, "work");

		const noDone = sessionFile(
			[
				{ type: "session", cwd: launchMetadata(interactiveScenario).cwd },
				{ type: "custom", customType: "pi-subagents_launch_metadata", data: launchMetadata(interactiveScenario) },
				{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "unrelated" }] } },
			],
			"no-done.jsonl",
		);

		violation(
			interactiveScenario,
			() => validators.validateChildSession({ workDir }, interactiveScenario, noDone),
			`Child session ${noDone} did not include ${interactiveScenario.childDoneText}`,
		);

		const wrongHeader = sessionFile(
			[
				{ type: "session", cwd: "/nope" },
				{ type: "custom", customType: "pi-subagents_launch_metadata", data: launchMetadata(interactiveScenario) },
				{
					type: "message",
					message: { role: "assistant", content: [{ type: "text", text: interactiveScenario.childDoneText }] },
				},
			],
			"wrong-header.jsonl",
		);

		violation(
			interactiveScenario,
			() => validators.validateChildSession({ workDir }, interactiveScenario, wrongHeader),
			`Child session cwd /nope did not match ${join(workDir, interactiveScenario.childWorkspaceName)}`,
		);
	});

	void it("validates against the newest launch metadata when several are present", () => {
		const workDir = join(dir, "work");

		const file = sessionFile(
			[
				{ type: "session", cwd: launchMetadata(interactiveScenario).cwd },
				{
					type: "custom",
					customType: "pi-subagents_launch_metadata",
					data: launchMetadata(interactiveScenario, { name: "stale-launch" }),
				},
				{ type: "custom", customType: "pi-subagents_launch_metadata", data: launchMetadata(interactiveScenario) },
				{
					type: "message",
					message: { role: "assistant", content: [{ type: "text", text: interactiveScenario.childDoneText }] },
				},
			],
			"newest.jsonl",
		);

		const { metadata } = validators.validateChildSession({ workDir }, interactiveScenario, file);

		assert.equal(metadata.name, interactiveScenario.childName);
	});
});

void describe("live-test-herdr strict session reader", () => {
	void it("surfaces the original ENOENT for an absent session instead of misclassifying it", () => {
		const absent = join(dir, "absent.jsonl");

		assert.throws(
			() => validators.validateChildSession({ workDir: dir }, interactiveScenario, absent),
			(error: NodeJS.ErrnoException) =>
				error.code === "ENOENT" && error.message === `ENOENT: no such file or directory, open '${absent}'`,
		);
	});

	void it("feeds only parsed content to classification: malformed lines are skipped, garbage-only means missing metadata", () => {
		const workDir = join(dir, "work");

		const valid = sessionFile(
			[
				{ type: "session", cwd: launchMetadata(interactiveScenario).cwd },
				{ type: "custom", customType: "pi-subagents_launch_metadata", data: launchMetadata(interactiveScenario) },
				{
					type: "message",
					message: { role: "assistant", content: [{ type: "text", text: interactiveScenario.childDoneText }] },
				},
			],
			"mixed.jsonl",
		);

		// Prepend malformed lines: they are skipped, the valid payload still classifies.
		writeFileSync(valid, `not-json\n\n${readFileSync(valid, "utf8")}`);

		assert.doesNotThrow(() => validators.validateChildSession({ workDir }, interactiveScenario, valid));

		const garbage = join(dir, "garbage.jsonl");

		writeFileSync(garbage, "not-json\n{\n");

		assert.throws(
			() => validators.validateChildSession({ workDir: dir }, interactiveScenario, garbage),
			(error: Error) => error.message === `Child session ${garbage} missing launch metadata`,
		);
	});
});
