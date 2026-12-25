// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "../../../test/support/index.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { test } from "node:test";
import { Type } from "typebox";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	type CreateAgentSessionOptions,
	SessionManager,
	SettingsManager,
	type ExtensionContext,
	type SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { createOrchestratorController, type OrchestratorController } from "../orchestrator-controller.ts";
import { appendOrchestratorSessionState } from "../orchestrator-state.ts";
import { createIsolatedModelRuntime } from "../../../test/support/model-runtime.ts";
import { offlineEndpoint } from "../../../test/support/offline-endpoint.ts";

const OFFLINE_MODEL: Omit<Model<Api>, "baseUrl"> = {
	id: "offline",
	name: "Offline fixture",
	provider: "offline",
	api: "anthropic-messages",
	reasoning: false,
	input: ["text"],
	contextWindow: 100_000,
	maxTokens: 100,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

type SdkHarness = {
	session: Awaited<ReturnType<typeof createAgentSession>>["session"];
	controller(): OrchestratorController;
	ctx(): ExtensionContext;
	reasons: SessionStartEvent["reason"][];
};

async function createSdkHarness(
	t: TestContext,
	options: { customTool?: boolean; noTools?: "builtin"; savedTools?: string[] } = {},
) {
	const dir = await mkdtemp(join(tmpdir(), "pi-orchestrator-sdk-"));
	t.after(() => rm(dir, { recursive: true, force: true }));

	const settingsManager = SettingsManager.inMemory({
		cacheWarming: "off",
		compaction: { enabled: false },
		retry: { enabled: false },
	});

	const sessionManager = SessionManager.inMemory(dir);

	if (options.savedTools) appendOrchestratorSessionState(sessionManager, true, options.savedTools);

	const { baseUrl } = await offlineEndpoint(t, "the orchestrator session");
	const modelRuntime = await createIsolatedModelRuntime();

	const reasons: SessionStartEvent["reason"][] = [];
	let currentController: OrchestratorController | undefined;
	let currentContext: ExtensionContext | undefined;

	const resourceLoader = new DefaultResourceLoader({
		cwd: dir,
		agentDir: dir,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noContextFiles: true,
		noPromptTemplates: true,
		noThemes: true,
		extensionFactories: [
			(pi) => {
				for (const name of ["subagent", ...(options.customTool ? ["custom"] : [])]) {
					pi.registerTool({
						name,
						label: name,
						description: name,
						parameters: Type.Object({}),
						execute: async () => ({ content: [], details: {} }),
					});
				}

				process.env.PI_CODING_AGENT_DIR = dir;
				currentController = createOrchestratorController(pi);
				pi.on("session_start", (event, ctx) => {
					reasons.push(event.reason);
					currentContext = ctx;
					currentController?.handleSessionStart(ctx, event.reason);
				});
			},
		],
	});

	await resourceLoader.reload();

	const sessionOptions: CreateAgentSessionOptions = {
		cwd: dir,
		agentDir: dir,
		modelRuntime,
		model: { ...OFFLINE_MODEL, baseUrl },
		resourceLoader,
		sessionManager,
		settingsManager,
	};

	if (options.noTools !== undefined) sessionOptions.noTools = options.noTools;

	const { session } = await createAgentSession(sessionOptions);

	t.after(async () => {
		await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
	});
	await session.bindExtensions({
		mode: "print",
		onError: ({ error }) => {
			throw error;
		},
	});

	const sdkHarness: SdkHarness = {
		session,
		controller() {
			if (!currentController) throw new Error("Orchestrator controller did not start");

			return currentController;
		},
		ctx() {
			if (!currentContext) throw new Error("The session did not start");

			return currentContext;
		},
		reasons,
	};

	return sdkHarness;
}

void test("Pi reload restores saved normal tools and keeps newly activated extension tools", async (t) => {
	const harness = await createSdkHarness(t, { customTool: true });
	const startupTools = harness.session.getActiveToolNames();

	assert.ok(startupTools.includes("custom"), "the extension tool is default-active at startup");
	assert.equal(harness.controller().setMode(true, harness.ctx()).ok, true);
	await harness.session.reload();

	assert.deepEqual(harness.reasons, ["startup", "reload"]);
	assert.deepEqual(harness.controller().getSnapshot(harness.ctx()).normalActiveTools, startupTools);
	assert.equal(harness.controller().setMode(false, harness.ctx()).ok, true);
	assert.deepEqual(harness.session.getActiveToolNames().toSorted(), startupTools.toSorted());
});

void test("fresh restricted startup does not restore registered but unselected built-ins", async (t) => {
	const savedTools = ["read", "bash", "edit", "write", "subagent"];
	const harness = await createSdkHarness(t, { noTools: "builtin", savedTools });
	const selectedTools = harness.session.getActiveToolNames();

	assert.deepEqual(selectedTools, ["subagent"], "noTools builtin disables selection but not registration");
	assert.ok(
		harness.session.getAllTools().some((tool) => tool.name === "read"),
		"the inactive read tool remains registered by Pi",
	);
	assert.equal(harness.controller().getSnapshot(harness.ctx()).currentMode, true);
	assert.deepEqual(harness.controller().getSnapshot(harness.ctx()).normalActiveTools, selectedTools);
	assert.equal(harness.controller().setMode(false, harness.ctx()).ok, true);
	assert.deepEqual(harness.session.getActiveToolNames(), selectedTools);
});
