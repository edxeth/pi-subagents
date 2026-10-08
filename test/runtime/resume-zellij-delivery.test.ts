import { resumeSubagentSession, type ResumeServiceRuntime } from "../../src/runtime/resume-service.ts";
import { resetZellijPlacementStateForTests, type ZellijPaneSnapshot } from "../../src/mux/zellij-placement.ts";
import {
	assert,
	afterEach,
	beforeEach,
	createTestDir,
	describe,
	it,
	join,
	readFileSync,
	rmSync,
	writeExecutable,
	writeFileSync,
	writeSubagentLaunchMetadataEntryForTest,
} from "../support/index.ts";
import { isolateAmbientSpawnGrant } from "../support/ambient-spawn-grant.ts";

isolateAmbientSpawnGrant();

/** A neutral resume runtime whose watchers settle immediately. */
function createResumeRuntime(): ResumeServiceRuntime {
	const emptyResult = { name: "", task: "", summary: "", exitCode: 0, elapsed: 0 };
	const emptyWatch = async () => emptyResult;

	return {
		isMuxAvailable: () => true,
		getShellReadyDelayMs: () => 0,
		watchBackgroundSubagent: emptyWatch,
		watchSubagent: emptyWatch,
		getWatcherSignal: (_running, controller) => controller.signal,
		startWidgetRefresh: () => {},
		getContextWindow: () => undefined,
		runningSubagents: new Map(),
	};
}

// Zellij seam: a zellij-target resume delivers its command inside the created
// command surface only, and group-less resumes keep separate placement groups.

function terminalPane(id: number): ZellijPaneSnapshot {
	return {
		id,
		is_plugin: false,
		is_floating: false,
		is_selectable: true,
		exited: false,
		pane_rows: 30,
		pane_columns: 120,
		tab_id: 1,
		tab_position: 0,
	};
}

void describe("zellij resume delivery seam", () => {
	const trackedEnv = [
		"FAKE_ZELLIJ_COUNTER",
		"FAKE_ZELLIJ_FOCUS",
		"FAKE_ZELLIJ_LOG",
		"FAKE_ZELLIJ_PANES",
		"PATH",
		"PI_SUBAGENT_MUX",
		"PI_SUBAGENT_PI_COMMAND",
		"PI_SUBAGENT_SESSION",
		"SHELL",
		"ZELLIJ_PANE_ID",
		"ZELLIJ_SESSION_NAME",
	] as const;

	type TrackedZellijEnv = Partial<Record<(typeof trackedEnv)[number], string>>;

	const originalEnv: TrackedZellijEnv = {};

	for (const key of trackedEnv) originalEnv[key] = process.env[key];

	let dir: string;
	let logFile: string;
	let panesFile: string;

	beforeEach(() => {
		dir = createTestDir();
		logFile = join(dir, "zellij.log");
		panesFile = join(dir, "panes.json");
		writeFileSync(logFile, "");
		writeFileSync(panesFile, JSON.stringify([terminalPane(10)]));

		writeExecutable(
			dir,
			"zellij",
			`#!/bin/sh
printf '%s | pane=%s\n' "$*" "\${ZELLIJ_PANE_ID:-}" >> "$FAKE_ZELLIJ_LOG"
if [ "$1" = "list-sessions" ]; then
  printf '%s [Created 1s ago]\n' "$ZELLIJ_SESSION_NAME"
  exit 0
fi
if [ "$1" = "--session" ]; then shift 2; fi
[ "$1" = "action" ] || exit 0
action="$2"
if [ "$action" = "list-panes" ]; then
  cat "$FAKE_ZELLIJ_PANES"
elif [ "$action" = "list-clients" ]; then
  printf 'CLIENT_ID ZELLIJ_PANE_ID RUNNING_COMMAND\n1         %s     shell\n' "$(cat "$FAKE_ZELLIJ_FOCUS")"
elif [ "$action" = "focus-pane-id" ]; then
  printf '%s' "$3" > "$FAKE_ZELLIJ_FOCUS"
elif [ "$action" = "new-pane" ]; then
  next=$(( $(cat "$FAKE_ZELLIJ_COUNTER") + 1 ))
  printf '%s' "$next" > "$FAKE_ZELLIJ_COUNTER"
  node -e 'const fs=require("fs"); const [path,id]=process.argv.slice(1); const panes=JSON.parse(fs.readFileSync(path,"utf8")); panes.push({id:Number(id),is_plugin:false,is_floating:false,is_selectable:true,exited:false,pane_rows:30,pane_columns:120,tab_id:1,tab_position:0}); fs.writeFileSync(path,JSON.stringify(panes));' "$FAKE_ZELLIJ_PANES" "$next"
  printf 'terminal_%s\n' "$next"
fi
		`,
		);

		process.env.PATH = `${dir}:${process.env.PATH ?? ""}`;
		process.env.PI_SUBAGENT_MUX = "zellij";
		process.env.ZELLIJ_SESSION_NAME = `seam-${dir.split("-").at(-1) ?? dir}`;
		process.env.ZELLIJ_PANE_ID = "10";
		process.env.FAKE_ZELLIJ_LOG = logFile;
		process.env.FAKE_ZELLIJ_PANES = panesFile;
		process.env.FAKE_ZELLIJ_FOCUS = join(dir, "focus.txt");
		writeFileSync(process.env.FAKE_ZELLIJ_FOCUS, "terminal_10");
		process.env.FAKE_ZELLIJ_COUNTER = join(dir, "counter");
		writeFileSync(process.env.FAKE_ZELLIJ_COUNTER, "29");
		process.env.SHELL = "/bin/sh";
		process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(dir, "fake-pi", "#!/bin/sh\nexit 0\n");
	});

	afterEach(() => {
		resetZellijPlacementStateForTests();

		for (const key of trackedEnv) {
			const value = originalEnv[key];

			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}

		rmSync(dir, { recursive: true, force: true });
	});

	async function seedInteractiveResume(name: string): Promise<string> {
		const sessionFile = join(dir, `${name}.jsonl`);

		writeFileSync(
			sessionFile,
			JSON.stringify({
				type: "session",
				version: 3,
				id: name,
				timestamp: new Date().toISOString(),
			}) + "\n",
		);
		await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
			version: 1,
			timestamp: new Date().toISOString(),
			name,
			agent: "scout",
			mode: "interactive",
			sessionMode: "fork",
			autoExit: false,
			parentClosePolicy: "terminate",
			blocking: false,
			async: true,
			denyTools: [],
			noContextFiles: false,
			noSession: false,
			agentConfigDir: dir,
			cwd: dir,
			boundarySystemPrompt: false,
		});

		return sessionFile;
	}

	void it("delivers a zellij resume only through the created command surface", async () => {
		const sessionFile = await seedInteractiveResume("zellij-seam-child");

		const running = await resumeSubagentSession({ sessionFile, task: "zellij seam probe" }, createResumeRuntime());

		const log = readFileSync(logFile, "utf8");
		assert.match(running.surface ?? "", /^pane:\d+$/);
		// The command starts inside the created pane (-- argv); a typed
		// follow-up would deliver it a second time.
		assert.match(log, /new-pane .* -- /);
		assert.doesNotMatch(log, /write-chars/);
		assert.doesNotMatch(log, /action write /);
	});

	void it("keeps two nested-session resumes in separate placement groups", async () => {
		const firstSession = await seedInteractiveResume("zellij-group-child-a");
		// A resume running inside a subagent child groups its placements by the
		// nested session; each nested session is its own placement group.
		process.env.PI_SUBAGENT_SESSION = firstSession;

		const first = await resumeSubagentSession(
			{ sessionFile: firstSession, task: "group probe a" },
			createResumeRuntime(),
		);

		const secondSession = await seedInteractiveResume("zellij-group-child-b");
		process.env.PI_SUBAGENT_SESSION = secondSession;

		const second = await resumeSubagentSession(
			{ sessionFile: secondSession, task: "group probe b" },
			createResumeRuntime(),
		);

		assert.match(first.surface ?? "", /^pane:\d+$/);
		assert.match(second.surface ?? "", /^pane:\d+$/);
		const log = readFileSync(logFile, "utf8");
		// Both fresh groups split at the parent pane; neither stacks on the
		// other resume's anchor pane.
		assert.match(log, /new-pane --direction (right|down) --tab-id 1/);
		const splits = log.split("new-pane --direction").length - 1;

		assert.ok(splits >= 2, `expected two parent splits, got log:\n${log}`);
		assert.doesNotMatch(log, /--stacked/);
	});
});
