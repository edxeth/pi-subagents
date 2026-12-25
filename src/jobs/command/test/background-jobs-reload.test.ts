import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strict as assert } from "node:assert";

const COMMAND = "sleep 600";

interface LegacyJob {
	id: string;
	command: string;
	cwd: string;
	logPath: string;
	pid?: number;
	startedAt: number;
	endedAt?: number;
	state: string;
	logCuts: number;
}

// WARNING: the job an earlier build (no titles) left in the V1 slot, seeded before any module of this build loads.
function seedLegacyJob(cwd: string) {
	assert.equal(globalThis.piSubagentsBackgroundJobsV1, undefined, "the slot is seeded before the new code loads");
	const child = spawn("sleep", ["600"], { detached: true, stdio: "ignore" });
	const listeners = new Set<() => void>();
	const stops: string[] = [];

	const job: LegacyJob = {
		id: "j-0bd1",
		command: COMMAND,
		cwd,
		logPath: join(cwd, "j-0bd1.log"),
		pid: child.pid,
		startedAt: Date.now() - 65_000,
		state: "running",
		logCuts: 0,
	};

	const ended = new Promise((resolve) => {
		child.once("exit", () => {
			job.state = stops[0] ?? "exited";
			job.endedAt = Date.now();

			for (const listener of listeners) listener();
			resolve(job);
		});
	});

	const entry = {
		job,
		ended,
		stop: (state: string) => {
			stops.push(state);

			if (child.pid !== undefined) process.kill(-child.pid, "SIGTERM");
		},
		shellExited: false,
		stopAfterScan: false,
		stopWatch: () => {},
		processTools: async () => {
			throw new Error("the legacy job left nothing to scan");
		},
		forgetRecord: () => {},
	};

	// oxlint-disable-next-line test-honesty/no-replaced-dependencies -- the V1 slot is the /reload contract under test: an earlier build left exactly this in it.
	Object.assign(globalThis, { piSubagentsBackgroundJobsV1: { entries: new Map([[job.id, entry]]), listeners } });

	return { job, stops, child, ended };
}

const cwd = mkdtempSync(join(tmpdir(), "jobs-reload-"));

const legacy = seedLegacyJob(cwd);

const { after, describe, FixtureTui, it, usePrivateAgentDir } = await import("../../../../test/support/index.ts");

const { registerBackgroundCommandTool } = await import("../background-command.ts");

const { registerSessionBash } = await import("../session-bash.ts");

const { renderBackgroundResult } = await import("../background-command-render.ts");

const { extensionContext, recordingUi, runStartEvent, toolContext } =
	await import("../../../../test/support/extension-context.ts");

const { ExtensionRecorder } = await import("../../../../test/support/extension-recorder.ts");

const { callableTools, piExecuteTool } = await import("../../../../test/support/pi-execute-tool.ts");

const { RENDER_KEY_HINTS, rendererTheme } = await import("../../../../test/support/theme.ts");

const { stripAnsi } = await import("../../../../test/support/overlay-harness.ts");

const { EXPANDED_PANELS_SETTINGS } = await import("../../../../test/support/expanded-panels.ts");

usePrivateAgentDir();

void describe("background jobs across /reload", () => {
	after(() => {
		legacy.child.kill("SIGKILL");
		rmSync(cwd, { recursive: true, force: true });
	});

	void it("lists, draws and stops through the new code a job an earlier build left in the V1 slot", async (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: legacy.job.startedAt + 65_000 });
		const theme = rendererTheme();
		const recorder = new ExtensionRecorder();
		const ui = recordingUi({ theme });

		process.env.PI_SUBAGENT_CACHE_DIR = join(cwd, "artifact-root");
		writeFileSync(
			join(process.env.PI_CODING_AGENT_DIR ?? "", "pi-subagents.json"),
			JSON.stringify(EXPANDED_PANELS_SETTINGS),
		);
		recorder.builtinToolNames.add("bash");
		recorder.setActiveTools(["bash"]);
		registerBackgroundCommandTool(recorder.api, () => true, registerSessionBash(recorder.api));
		recorder.emit({ type: "session_start", reason: "startup" }, extensionContext({ cwd, ui }));
		recorder.emit(runStartEvent(cwd), extensionContext({ cwd }));

		const ctx: ReturnType<typeof toolContext> = toolContext({
			hasUI: false,
			cwd,
			tools: callableTools(["bash"]),
			executeTool: piExecuteTool(
				recorder,
				() => "",
				() => ctx,
			),
		});

		const tool = recorder.tools.get("exec_command");

		assert.ok(tool);

		const list = await tool.execute("c1", { action: "status" }, undefined, undefined, ctx);
		const said = list.content.map((block) => (block.type === "text" ? block.text : "")).join("");

		assert.match(said, new RegExp(`^${legacy.job.id} running for 1m 5s: ${COMMAND}$`));

		const drawn = renderBackgroundResult(list, { expanded: false }, theme, RENDER_KEY_HINTS, (code) => code.split("\n"))
			.render(100)
			.map(stripAnsi);

		assert.match(drawn[0] ?? "", new RegExp(`^ {2}⏵ ${legacy.job.id} {2}${COMMAND} {2}running `), drawn.join("|"));
		const shown = ui.widgets.findLast((entry) => entry.key === "background-jobs")?.content;

		assert.ok(shown !== undefined && !Array.isArray(shown), "the installed Jobs panel is a component");
		const panel = shown(new FixtureTui(102), theme).render(102).map(stripAnsi);

		assert.match(panel[1] ?? "", new RegExp(`^ └─ ▸ ${COMMAND} · ${legacy.job.id} · 1m 5s$`), panel.join("|"));
		const stopped = await tool.execute("c2", { action: "stop", id: legacy.job.id }, undefined, undefined, ctx);

		assert.match(
			stopped.content.map((block) => (block.type === "text" ? block.text : "")).join(""),
			new RegExp(`^Stopping job ${legacy.job.id}: SIGTERM now`),
		);
		assert.deepEqual(legacy.stops, ["stopped"], "the earlier build's own stop callback ran");
		await legacy.ended;
		assert.equal(legacy.job.state, "stopped");
	});
});
