import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createTestDir, assert, describe, it } from "../support/index.ts";

const run = promisify(execFile);

const REPO_ROOT = new URL("../..", import.meta.url);

/**
 * Drives the real SDK extension loading in a fresh process, in the order a
 * spawning child with an explicit extension list sees (prep.ts loads the
 * mandatory child extension before the main extension; the SDK keeps the FIRST
 * registration of a tool name), under the default SDK loader. Executing the
 * winning title tool must not touch runtime module state: a lazy runtime-state
 * import used to initialize a second state instance under the default Jiti
 * loader, aborting the live module controller and resetting the widget manager
 * mid-run (see the module comment in set-tab-title.ts). The probe runs offline:
 * an empty TMUX value routes the call to the mux-unavailable answer.
 */
const TITLE_ORDER_PROBE = `
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

for (const key of Object.keys(process.env)) if (key.startsWith("PI_SUBAGENT_")) delete process.env[key];
delete process.env.JITI_TRY_NATIVE;
delete process.env.PI_DENY_TOOLS;
process.env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE = "1";
process.env.PI_SUBAGENT_MUX = "tmux";
process.env.TMUX = "";

const repo = process.argv[2];
const dir = mkdtempSync(join(tmpdir(), "title-order-"));
process.env.PI_CODING_AGENT_DIR = dir;
mkdirSync(join(dir, "agents"), { recursive: true });
writeFileSync(
	join(dir, "agents", "order-worker.md"),
	"---\\nname: order-worker\\ndescription: Offline fixture\\nmode: background\\nspawning: true\\nextensions: none\\n---\\n\\nOffline fixture.",
);

try {
	const sdkUrl = "file://" + repo + "/node_modules/@earendil-works/pi-coding-agent/dist/index.js";
	const { discoverAndLoadExtensions } = await import(sdkUrl);
	const mandatoryPath = repo + "/src/tools/subagent-done.ts";
	const mainPath = repo + "/src/index.ts";
	const loaded = await discoverAndLoadExtensions([mandatoryPath, mainPath], dir, dir);

	assert.deepEqual(loaded.errors, []);
	assert.equal(loaded.extensions.length, 2);

	// First registration per name wins, matching the SDK's tool selection.
	const owner = loaded.extensions.find((extension) => extension.tools.has("set_tab_title"));
	assert.ok(owner, "the title tool must be registered");
	assert.equal(owner.path, mandatoryPath);
	assert.ok(loaded.extensions[1].tools.has("set_tab_title"), "the main extension must also be active");

	const tool = owner.tools.get("set_tab_title")?.definition;
	assert.ok(tool);

	const abortSlot = Symbol.for("pi-subagents/poll-abort-controller");
	const widgetSlot = Symbol.for("pi-subagents/widget-manager");
	const controllerBefore = Object.getOwnPropertyDescriptor(globalThis, abortSlot)?.value;
	const widgetBefore = Object.getOwnPropertyDescriptor(globalThis, widgetSlot)?.value;
	assert.ok(controllerBefore && widgetBefore, "runtime state globals must be initialized");

	let abortEvents = 0;
	let widgetResetCalls = 0;
	controllerBefore.signal.addEventListener("abort", () => abortEvents++);
	const realReset = widgetBefore.reset.bind(widgetBefore);
	widgetBefore.reset = () => {
		widgetResetCalls++;
		return realReset();
	};

	const result = await tool.execute("title-order", { title: "Registration order probe" }, undefined, undefined, {});

	const controllerAfter = Object.getOwnPropertyDescriptor(globalThis, abortSlot)?.value;
	process.stdout.write(JSON.stringify({
		// The repo prefix is stripped so the parent assertion stays machine-independent.
		selectedOwner: owner.path.startsWith(repo) ? owner.path.slice(repo.length) : owner.path,
		controllerChanged: controllerBefore !== controllerAfter,
		oldControllerAborted: controllerBefore.signal.aborted,
		abortEvents,
		widgetResetCalls,
		details: result.details,
	}));
} finally {
	rmSync(dir, { recursive: true, force: true });
}
`;

void describe("title tool registration order", () => {
	void it("executes the helper-first title tool without aborting or resetting live runtime state", async () => {
		const dir = createTestDir();
		const probePath = join(dir, "title-order-probe.mjs");
		writeFileSync(probePath, TITLE_ORDER_PROBE);

		const childEnv: NodeJS.ProcessEnv = { ...process.env };

		for (const key of Object.keys(childEnv)) {
			if (key.startsWith("PI_SUBAGENT_") || key === "PI_DENY_TOOLS" || key === "JITI_TRY_NATIVE") {
				delete childEnv[key];
			}
		}

		const repoRoot = fileURLToPath(REPO_ROOT).replace(/\/+$/, "");
		const { stdout } = await run(process.execPath, [probePath, repoRoot], { env: childEnv, cwd: dir });

		// The probe's output shape is fully deterministic, so the assertion is exact.
		assert.equal(
			stdout.trim(),
			JSON.stringify({
				selectedOwner: "/src/tools/subagent-done.ts",
				controllerChanged: false,
				oldControllerAborted: false,
				abortEvents: 0,
				widgetResetCalls: 0,
				details: { error: "mux not available" },
			}),
		);
	});
});
