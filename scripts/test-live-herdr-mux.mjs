#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import process from "node:process";
import { isJsonObject, readJsonString } from "../src/session/session-json.ts";
import { acquireLiveWindowLock } from "./live-test-guard.mjs";
import { pollUntil, sleep } from "./live-test-poll.mjs";

const SCRIPT_NAME = "test-live-herdr-mux";

const OPT_IN_ENV = "PI_SUBAGENT_ALLOW_LIVE_WINDOWS";

const HERDR_TIMEOUT_MS = 10_000;

const INNER_RESULT_TIMEOUT_MS = 45_000;

const SCREEN_TIMEOUT_MS = 15_000;

const POLL_INTERVAL_MS = 250;

const repoRoot = resolve(import.meta.dirname, "..");

function trimForError(text) {
	const trimmed = String(text ?? "").trim();

	return trimmed.length > 800 ? `${trimmed.slice(0, 800)}…` : trimmed;
}

function shellQuote(value) {
	return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function runHerdrRaw(args, options = {}) {
	return execFileSync("herdr", args, {
		cwd: repoRoot,
		encoding: "utf8",
		timeout: HERDR_TIMEOUT_MS,
		...options,
	});
}

function runHerdrQuiet(args) {
	try {
		execFileSync("herdr", args, {
			cwd: repoRoot,
			stdio: "ignore",
			timeout: HERDR_TIMEOUT_MS,
		});
	} catch {}
}

function parseHerdrJson(operation, output) {
	try {
		return JSON.parse(output);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(
			`herdr ${operation} returned malformed JSON: ${message}; output: ${trimForError(output) || "(empty)"}`,
			{ cause: error },
		);
	}
}

function runHerdrJson(operation, args, options = {}) {
	const output = runHerdrRaw(args, options);
	const parsed = parseHerdrJson(operation, output);

	if (isJsonObject(parsed) && "error" in parsed) {
		const error = parsed.error;
		const code = (isJsonObject(error) ? readJsonString(error.code) : undefined) ?? "unknown";

		const message = (isJsonObject(error) ? readJsonString(error.message) : undefined) ?? trimForError(output);

		throw new Error(`herdr ${operation} failed: ${code}: ${message}`);
	}

	return parsed;
}

function herdrResult(operation, args) {
	const envelope = runHerdrJson(operation, args);

	if (!isJsonObject(envelope) || !isJsonObject(envelope.result)) {
		throw new Error(`herdr ${operation} returned malformed API envelope`);
	}

	return envelope.result;
}

function paneFromResult(operation, args) {
	const result = herdrResult(operation, args);
	const pane = result.pane;

	if (!isJsonObject(pane) || readJsonString(pane.pane_id) === undefined) {
		throw new Error(`herdr ${operation} returned no pane_id`);
	}

	return pane;
}

function workspaceFromResult(operation, args) {
	const result = herdrResult(operation, args);
	const workspace = result.workspace;

	if (!isJsonObject(workspace) || readJsonString(workspace.workspace_id) === undefined) {
		throw new Error(`herdr ${operation} returned no workspace_id`);
	}

	return workspace;
}

function listTabs() {
	const result = herdrResult("tab list", ["tab", "list"]);

	return Array.isArray(result.tabs) ? result.tabs : [];
}

function closePaneQuiet(paneId) {
	if (!paneId) return;
	runHerdrQuiet(["pane", "close", paneId]);
}

function closeTabQuiet(tabId) {
	if (!tabId) return;
	runHerdrQuiet(["tab", "close", tabId]);
}

function restoreWorkspaceQuiet(workspaceId, label) {
	if (!workspaceId || !label) return;

	try {
		herdrResult("workspace rename", ["workspace", "rename", workspaceId, label]);
	} catch {}
}

function sweepMarkedTabs(marker) {
	for (const tab of listTabs()) {
		if (readJsonString(tab?.label)?.includes(marker) && readJsonString(tab.tab_id) !== undefined) {
			closeTabQuiet(tab.tab_id);
		}
	}
}

function requireCompatibleHerdrServer() {
	let status;

	try {
		status = runHerdrJson("status server", ["status", "server", "--json"]);
	} catch (error) {
		if (error?.code === "ENOENT") {
			throw new Error("herdr is not on PATH", { cause: error });
		}

		throw error;
	}

	if (!isJsonObject(status)) {
		throw new Error("herdr status server returned a non-object status");
	}

	if (status.running !== true) {
		throw new Error(`herdr server is not running: ${JSON.stringify(status)}`);
	}

	if (status.compatible !== true) {
		throw new Error(`herdr server protocol is not compatible: ${JSON.stringify(status)}`);
	}

	return status;
}

async function waitForResultFile(resultPath, parentPaneId) {
	const result = await pollUntil(
		() => (existsSync(resultPath) ? JSON.parse(readFileSync(resultPath, "utf8")) : undefined),
		{
			timeoutMs: INNER_RESULT_TIMEOUT_MS,
			intervalMs: POLL_INTERVAL_MS,
		},
	);

	if (result !== undefined) return result;

	let parentScreen = "";

	try {
		parentScreen = runHerdrRaw([
			"pane",
			"read",
			parentPaneId,
			"--source",
			"recent",
			"--lines",
			"80",
			"--format",
			"text",
		]);
	} catch (error) {
		parentScreen = error instanceof Error ? error.message : String(error);
	}

	throw new Error(
		`Timed out waiting for inner Herdr mux smoke result at ${resultPath}. Parent pane output:\n${trimForError(parentScreen)}`,
	);
}

function writeInnerResult(payload) {
	const resultPath = process.env.PI_SUBAGENT_HERDR_SMOKE_RESULT;

	if (!resultPath) throw new Error("PI_SUBAGENT_HERDR_SMOKE_RESULT is not set");
	writeFileSync(resultPath, JSON.stringify(payload, null, 2), "utf8");
}

async function waitForScreen(readFn, paneId, needle) {
	let lastScreen = "";

	const matched = await pollUntil(
		async () => {
			lastScreen = await readFn(paneId, 120);

			return lastScreen.includes(needle) ? lastScreen : undefined;
		},
		{ timeoutMs: SCREEN_TIMEOUT_MS, intervalMs: POLL_INTERVAL_MS },
	);

	if (matched !== undefined) return matched;

	throw new Error(`Timed out waiting for ${needle} in Herdr pane ${paneId}. Last screen:\n${trimForError(lastScreen)}`);
}

async function loadMuxApi() {
	const {
		closeSurface,
		createSurface,
		createSurfaceSplit,
		readScreen,
		readScreenAsync,
		renameCurrentTab,
		renameWorkspace,
		sendCommand,
		sendShellCommand,
	} = await import("../src/mux.ts");

	const { getHerdrCurrentPane, getHerdrTab, getHerdrWorkspace } = await import("../src/mux/herdr.ts");

	return {
		closeSurface,
		createSurface,
		createSurfaceSplit,
		readScreen,
		readScreenAsync,
		renameCurrentTab,
		renameWorkspace,
		sendCommand,
		sendShellCommand,
		getHerdrCurrentPane,
		getHerdrTab,
		getHerdrWorkspace,
	};
}

function resolveParentContext(api, surfaces) {
	const { getHerdrCurrentPane, getHerdrWorkspace } = api;

	if (process.env.PI_SUBAGENT_MUX !== "herdr") {
		throw new Error("PI_SUBAGENT_MUX was not forced to herdr in the inner smoke pane");
	}

	const parentPane = getHerdrCurrentPane();

	if (!parentPane.paneId || !parentPane.tabId || !parentPane.workspaceId) {
		throw new Error(`Current Herdr pane metadata was incomplete: ${JSON.stringify(parentPane)}`);
	}

	surfaces.workspaceId = parentPane.workspaceId;
	const workspaceBefore = getHerdrWorkspace(parentPane.workspaceId);
	surfaces.originalWorkspaceLabel = workspaceBefore.label ?? "";

	return parentPane;
}

function verifyParentTabRename(api, parentPane, marker) {
	const { renameCurrentTab, getHerdrTab } = api;
	const renamedTabLabel = `${marker} parent renamed`;
	renameCurrentTab(renamedTabLabel);
	const parentTabAfterRename = getHerdrTab(parentPane.tabId);

	if (parentTabAfterRename.label !== renamedTabLabel) {
		throw new Error(`Expected parent tab label ${renamedTabLabel}, got ${parentTabAfterRename.label ?? "(missing)"}`);
	}
}

function verifyWorkspaceRenameCycle(api, surfaces, marker) {
	const { renameWorkspace, getHerdrWorkspace } = api;

	if (!surfaces.originalWorkspaceLabel) return false;

	const renamedWorkspaceLabel = `${marker} workspace renamed`;
	renameWorkspace(renamedWorkspaceLabel);
	const workspaceAfterRename = getHerdrWorkspace(surfaces.workspaceId);

	if (workspaceAfterRename.label !== renamedWorkspaceLabel) {
		throw new Error(
			`Expected workspace label ${renamedWorkspaceLabel}, got ${workspaceAfterRename.label ?? "(missing)"}`,
		);
	}

	renameWorkspace(surfaces.originalWorkspaceLabel);
	const workspaceAfterRestore = getHerdrWorkspace(surfaces.workspaceId);

	if (workspaceAfterRestore.label !== surfaces.originalWorkspaceLabel) {
		throw new Error(
			`Expected restored workspace label ${surfaces.originalWorkspaceLabel}, got ${workspaceAfterRestore.label ?? "(missing)"}`,
		);
	}

	return true;
}

function childPaneTitle(childPane) {
	return (
		readJsonString(childPane.label) ??
		readJsonString(childPane.terminal_title_stripped) ??
		readJsonString(childPane.terminal_title) ??
		""
	);
}

async function verifyChildPlacement(api, surfaces, marker, parentPane) {
	const { createSurface } = api;
	const childPaneId = await createSurface(`${marker} child`);
	surfaces.childPaneId = childPaneId;
	const childPane = paneFromResult("pane get", ["pane", "get", childPaneId]);
	const childTabId = readJsonString(childPane.tab_id) ?? "";
	surfaces.childTabId = childTabId;

	if (!childTabId || childTabId !== parentPane.tabId) {
		throw new Error(
			`Expected default Herdr auto placement to keep the child in parent tab ${parentPane.tabId}; child pane: ${JSON.stringify(childPane)}`,
		);
	}

	if (childPane.workspace_id !== surfaces.workspaceId) {
		throw new Error(
			`Expected child workspace ${surfaces.workspaceId}, got ${readJsonString(childPane.workspace_id) ?? "(missing)"}`,
		);
	}

	const title = childPaneTitle(childPane);

	if (!title.includes(marker)) {
		throw new Error(`Expected child pane title to include ${marker}, got ${title || "(missing)"}`);
	}
}

function verifySplitPlacement(api, surfaces, marker) {
	const { createSurfaceSplit } = api;
	const splitPaneId = createSurfaceSplit(`${marker} split`, "right", surfaces.childPaneId);
	surfaces.splitPaneId = splitPaneId;
	const splitPane = paneFromResult("pane get", ["pane", "get", splitPaneId]);

	if (splitPane.tab_id !== surfaces.childTabId) {
		throw new Error(
			`Expected explicit Herdr split to stay in child tab ${surfaces.childTabId}, got ${readJsonString(splitPane.tab_id) ?? "(missing)"}`,
		);
	}

	if (splitPane.workspace_id !== surfaces.workspaceId) {
		throw new Error(
			`Expected split workspace ${surfaces.workspaceId}, got ${readJsonString(splitPane.workspace_id) ?? "(missing)"}`,
		);
	}
}

async function verifyOverflowFallback(api, surfaces, marker, parentPane) {
	const { createSurface, closeSurface } = api;
	process.env.PI_SUBAGENT_HERDR_MIN_COLUMNS = "100000";
	const overflowPaneId = await createSurface(`${marker} overflow`);
	delete process.env.PI_SUBAGENT_HERDR_MIN_COLUMNS;
	surfaces.overflowPaneId = overflowPaneId;
	const overflowPane = paneFromResult("pane get", ["pane", "get", overflowPaneId]);
	surfaces.overflowTabId = readJsonString(overflowPane.tab_id) ?? "";

	if (!surfaces.overflowTabId || surfaces.overflowTabId === parentPane.tabId) {
		throw new Error(`Expected unsafe auto placement to use a dedicated tab: ${JSON.stringify(overflowPane)}`);
	}

	closeSurface(overflowPaneId);
	surfaces.overflowPaneId = "";
}

async function verifyCommandRoundTrip(api, marker, childPaneId) {
	const { readScreen, readScreenAsync, sendCommand, sendShellCommand } = api;
	const shortToken = marker.split("-").at(-1) ?? String(Date.now());
	const commandNeedle = `cmd-${shortToken}`;
	const shellNeedle = `sh-${shortToken}`;
	sendCommand(childPaneId, `printf '${commandNeedle}\\n'`);

	const syncScreen = await waitForScreen(
		(pane, lines) => Promise.resolve(readScreen(pane, lines)),
		childPaneId,
		commandNeedle,
	);

	sendCommand(childPaneId, "");
	sendShellCommand(childPaneId, `printf '${shellNeedle}\\n'`);
	const asyncScreen = await waitForScreen(readScreenAsync, childPaneId, shellNeedle);

	if (!syncScreen.includes(commandNeedle) || !asyncScreen.includes(shellNeedle)) {
		throw new Error("Herdr screen reads did not include the sent command markers");
	}

	return { syncScreen, asyncScreen, commandNeedle, shellNeedle };
}

function closeCreatedSplitAndChild(api, surfaces) {
	const { closeSurface } = api;
	closeSurface(surfaces.splitPaneId);
	surfaces.splitPaneId = "";
	closeSurface(surfaces.childPaneId);
	closeSurface(surfaces.childPaneId);
}

function reportInnerFailure(surfaces, marker, error) {
	if (surfaces.originalWorkspaceLabel) restoreWorkspaceQuiet(surfaces.workspaceId, surfaces.originalWorkspaceLabel);
	delete process.env.PI_SUBAGENT_HERDR_MIN_COLUMNS;

	if (surfaces.overflowPaneId) closePaneQuiet(surfaces.overflowPaneId);

	if (surfaces.splitPaneId) closePaneQuiet(surfaces.splitPaneId);

	if (surfaces.childPaneId) closePaneQuiet(surfaces.childPaneId);
	writeInnerResult({
		status: "error",
		marker,
		childPaneId: surfaces.childPaneId,
		childTabId: surfaces.childTabId,
		error: error instanceof Error ? (error.stack ?? error.message) : String(error),
	});
	process.exitCode = 1;
}

async function runInner() {
	const marker = process.env.PI_SUBAGENT_HERDR_SMOKE_MARKER;

	if (!marker) throw new Error("PI_SUBAGENT_HERDR_SMOKE_MARKER is not set");

	const surfaces = {
		childPaneId: "",
		childTabId: "",
		splitPaneId: "",
		overflowPaneId: "",
		overflowTabId: "",
		workspaceId: "",
		originalWorkspaceLabel: "",
	};

	try {
		const api = await loadMuxApi();
		const parentPane = resolveParentContext(api, surfaces);
		verifyParentTabRename(api, parentPane, marker);
		const workspaceRenameVerified = verifyWorkspaceRenameCycle(api, surfaces, marker);
		await verifyChildPlacement(api, surfaces, marker, parentPane);
		verifySplitPlacement(api, surfaces, marker);
		await verifyOverflowFallback(api, surfaces, marker, parentPane);
		const commandReads = await verifyCommandRoundTrip(api, marker, surfaces.childPaneId);
		closeCreatedSplitAndChild(api, surfaces);

		writeInnerResult({
			status: "ok",
			marker,
			parentPaneId: parentPane.paneId,
			parentTabId: parentPane.tabId,
			workspaceId: surfaces.workspaceId,
			childPaneId: surfaces.childPaneId,
			childTabId: surfaces.childTabId,
			splitPaneVerified: true,
			sameTabPlacementVerified: surfaces.childTabId === parentPane.tabId,
			smallWindowFallbackVerified: surfaces.overflowTabId !== parentPane.tabId,
			commandReadVerified: commandReads.syncScreen.includes(commandReads.commandNeedle),
			asyncReadVerified: commandReads.asyncScreen.includes(commandReads.shellNeedle),
			titleRenameVerified: true,
			workspaceRenameVerified,
			closeCleanupVerified: true,
		});
	} catch (error) {
		reportInnerFailure(surfaces, marker, error);
	}
}

function createParentTab(marker) {
	const created = herdrResult("tab create", [
		"tab",
		"create",
		"--cwd",
		repoRoot,
		"--label",
		`${marker} parent`,
		"--no-focus",
	]);

	const parentPane = created.root_pane ?? created.pane;
	const parentTab = created.tab;

	if (!isJsonObject(parentPane) || readJsonString(parentPane.pane_id) === undefined) {
		throw new Error(`herdr tab create did not return a parent root pane: ${JSON.stringify(created)}`);
	}

	if (!isJsonObject(parentTab) || readJsonString(parentTab.tab_id) === undefined) {
		throw new Error(`herdr tab create did not return a parent tab: ${JSON.stringify(created)}`);
	}

	return { parentPane, parentTab };
}

function captureWorkspaceLabel(workspaceId) {
	if (!workspaceId) return "";

	const workspace = workspaceFromResult("workspace get", ["workspace", "get", workspaceId]);

	return workspace.label ?? "";
}

async function runInnerSmoke(marker, resultPath, parentPaneId) {
	const innerEnv = [
		`${OPT_IN_ENV}=1`,
		"PI_SUBAGENT_MUX=herdr",
		"PI_SUBAGENT_HERDR_MIN_COLUMNS=1",
		"PI_SUBAGENT_HERDR_MIN_ROWS=1",
		`PI_SUBAGENT_HERDR_SMOKE_MARKER=${shellQuote(marker)}`,
		`PI_SUBAGENT_HERDR_SMOKE_RESULT=${shellQuote(resultPath)}`,
	].join(" ");

	const innerCommand = `cd ${shellQuote(repoRoot)} && ${innerEnv} node ${shellQuote(import.meta.filename)} --inner`;
	runHerdrRaw(["pane", "run", parentPaneId, innerCommand]);

	return waitForResultFile(resultPath, parentPaneId);
}

function assertInnerResultFlags(result) {
	if (
		!result.smallWindowFallbackVerified ||
		!result.commandReadVerified ||
		!result.asyncReadVerified ||
		!result.titleRenameVerified ||
		!result.closeCleanupVerified ||
		!result.splitPaneVerified
	) {
		throw new Error(`Herdr mux live smoke did not verify all required behavior: ${JSON.stringify(result, null, 2)}`);
	}
}

function assertInnerResult(result, parentTabId) {
	if (result.status !== "ok") {
		throw new Error(`Inner Herdr mux smoke failed: ${JSON.stringify(result, null, 2)}`);
	}

	if (result.parentTabId !== parentTabId) {
		throw new Error(`Inner smoke ran in unexpected parent tab ${result.parentTabId}; expected ${parentTabId}`);
	}

	if (result.sameTabPlacementVerified !== true || result.childTabId !== parentTabId) {
		throw new Error(`Herdr createSurface did not prove same-tab auto placement: ${JSON.stringify(result, null, 2)}`);
	}

	assertInnerResultFlags(result);
}

function printOuterSummary(status, result) {
	console.log(
		JSON.stringify(
			{
				status: "passed",
				script: SCRIPT_NAME,
				herdr: {
					version: status.version,
					protocol: status.protocol,
					compatible: status.compatible,
				},
				parentPaneId: result.parentPaneId,
				parentTabId: result.parentTabId,
				childPaneId: result.childPaneId,
				childTabId: result.childTabId,
				sameTabPlacementVerified: result.sameTabPlacementVerified,
				smallWindowFallbackVerified: result.smallWindowFallbackVerified,
				splitPaneVerified: result.splitPaneVerified,
				commandReadVerified: result.commandReadVerified,
				asyncReadVerified: result.asyncReadVerified,
				titleRenameVerified: result.titleRenameVerified,
				workspaceRenameVerified: result.workspaceRenameVerified,
				closeCleanupVerified: result.closeCleanupVerified,
			},
			null,
			2,
		),
	);
}

async function runOuter() {
	if (process.env[OPT_IN_ENV] !== "1") {
		console.log(
			`SKIP ${SCRIPT_NAME}: set ${OPT_IN_ENV}=1 to run the real live Herdr mux smoke. No Herdr panes or tabs were created.`,
		);

		return;
	}

	const releaseLock = acquireLiveWindowLock(SCRIPT_NAME);
	const marker = `pi-subagents-herdr-mux-smoke-${Date.now()}-${process.pid}`;
	const tmpRoot = mkdtempSync(`${tmpdir()}/pi-herdr-mux-smoke-`);
	const resultPath = resolve(tmpRoot, "result.json");
	let parentPaneId = "";
	let parentTabId = "";
	let workspaceId = "";
	let originalWorkspaceLabel = "";

	try {
		const status = requireCompatibleHerdrServer();

		const { parentPane, parentTab } = createParentTab(marker);

		parentPaneId = parentPane.pane_id;
		parentTabId = parentTab.tab_id;
		workspaceId = parentPane.workspace_id || parentTab.workspace_id || "";
		originalWorkspaceLabel = captureWorkspaceLabel(workspaceId);

		await sleep(500);

		const result = await runInnerSmoke(marker, resultPath, parentPaneId);

		assertInnerResult(result, parentTabId);

		printOuterSummary(status, result);
	} finally {
		restoreWorkspaceQuiet(workspaceId, originalWorkspaceLabel);
		sweepMarkedTabs(marker);
		closeTabQuiet(parentTabId);
		closePaneQuiet(parentPaneId);
		releaseLock();

		if (process.env.PI_SUBAGENT_KEEP_E2E_TMP === "1") {
			console.error(`kept temp dir: ${tmpRoot}`);
		} else {
			rmSync(tmpRoot, { recursive: true, force: true });
		}
	}
}

if (process.argv.includes("--inner")) {
	await runInner();
} else {
	await runOuter();
}
