import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { mock } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const packageRoot = process.argv[2] ? resolve(process.argv[2]) : undefined;

const manifest = packageRoot ? JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8")) : undefined;

const sdkEntry = packageRoot
	? pathToFileURL(join(packageRoot, manifest.exports["."].import)).href
	: import.meta.resolve("@earendil-works/pi-coding-agent");

const sdk = await import(sdkEntry);

const overlay = process.argv[3] ? resolve(process.argv[3]) : undefined;

const provider = overlay ? "anthropic" : "cache-offline";

const freshKey = overlay ? "sk-ant-oat-fresh-offline-key" : "fresh-offline-key";

const dir = await mkdtemp(join(tmpdir(), "pi-cache-sdk-"));

const originalStream = sdk.ModelRuntime.prototype.streamSimple;

const originalEmit = sdk.ExtensionRunner.prototype.emit;

const fetchSpy = mock.method(globalThis, "fetch");

let session;

let server;

let close = () => {};

try {
	const events = sdk.createEventBus();
	close = () => events.emit("cache-test:close", {});
	const calls = [];
	const wireBodies = [];
	const transportErrors = [];
	events.on("cache-test:transport-error", (error) => transportErrors.push(error));

	let baseUrl = "https://invalid.example";

	if (overlay) {
		const serve = async (request, response) => {
			try {
				const chunks = [];

				for await (const chunk of request) chunks.push(chunk);
				const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
				wireBodies.push(body);
				calls.push({
					key: request.headers.authorization?.replace(/^Bearer /, ""),
					nonce: request.headers["x-offline-nonce"],
					cap: body.max_tokens,
				});

				const tool = body.tools.find((entry) => entry.name.toLowerCase().includes("offline_delegate"));

				assert.ok(tool, "the real encoder must include the test tool");

				const streamEvents = [
					{
						type: "message_start",
						message: {
							id: "offline",
							type: "message",
							role: "assistant",
							model: "fixture",
							content: [],
							usage: {
								input_tokens: 0,
								cache_read_input_tokens: 200_000,
								cache_creation_input_tokens: 0,
								output_tokens: 0,
							},
						},
					},
					{
						type: "content_block_start",
						index: 0,
						content_block: {
							type: "tool_use",
							id: "offline-tool",
							name: tool.name,
							input: {},
						},
					},
					{
						type: "content_block_delta",
						index: 0,
						delta: { type: "input_json_delta", partial_json: "{}" },
					},
					{ type: "content_block_stop", index: 0 },
					{
						type: "message_delta",
						delta: { stop_reason: "tool_use", stop_sequence: null },
						usage: { output_tokens: 1 },
					},
					{ type: "message_stop" },
				];

				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(streamEvents.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
			} catch (error) {
				transportErrors.push(String(error));
				response.writeHead(500);
				response.end(String(error));
			}
		};

		server = createServer((request, response) => {
			void serve(request, response);
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		baseUrl = `http://127.0.0.1:${server.address().port}`;
	}

	let tools = 0;
	let headers = 0;
	let payloads = 0;
	const errors = [];
	const statuses = [];
	events.on("cache-test:sent", (request) => calls.push(request));
	events.on("cache-test:tool", () => {
		tools++;
	});
	events.on("cache-test:header", () => {
		headers++;
	});
	events.on("cache-test:payload", () => {
		payloads++;
	});

	const model = {
		id: overlay ? "claude-offline-fixture" : "fixture",
		provider,
		name: "Offline fixture",
		api: "anthropic-messages",
		baseUrl,
		reasoning: false,
		input: ["text"],
		contextWindow: 1_000_000,
		maxTokens: 1000,
		promptCache: { short: 300, long: 3600 },
		compat: { supportsLongCacheRetention: true },
		cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
	};

	const extension = join(dir, "offline.ts");
	await writeFile(
		extension,
		`
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/compat";
import { mock as offlineClock } from "node:test";
import assert from "node:assert/strict";
${
	overlay
		? `import { createAnthropicStreamOverlay } from ${JSON.stringify(overlay)};
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";`
		: ""
}
import { registerDelegatedCacheWarming } from ${JSON.stringify(join(repo, "src/cache-warming/cache-warming-provider.ts"))};
import { outstandingWork } from ${JSON.stringify(join(repo, "src/child-run/outstanding-work.ts"))};
export default function(pi) {
 pi.registerFlag("cache-offline-smoke", {type:"boolean", description:"Run only the offline cache test"});
 const lifetime = new AbortController();
 registerDelegatedCacheWarming(pi, lifetime.signal, () => false);
 pi.events.on("cache-test:close", () => { lifetime.abort(); outstandingWork.running.clear(); });
 let generation = 0;
 pi.on("before_provider_headers", event => { event.headers["x-offline-nonce"] = String(++generation); pi.events.emit("cache-test:header", {}); });
 pi.on("before_provider_request", () => { pi.events.emit("cache-test:payload", {}); });
 pi.on("turn_end", () => {});
 pi.registerTool({ name:"offline_delegate", label:"Delegate", description:"Offline test", parameters:{type:"object",properties:{}},
  async execute() { pi.events.emit("cache-test:tool", {}); outstandingWork.running.set("child",{id:"child",name:"child",task:"offline",mode:"background",executionState:"running",deliveryState:"detached",parentClosePolicy:"terminate",async:true,sessionFile:"unused",startTime:Date.now()}); return {content:[{type:"text",text:"started"}],details:{},terminate:true}; }
 });
 pi.registerProvider(${JSON.stringify(provider)}, {api:"anthropic-messages",apiKey:${JSON.stringify(overlay ? "sk-ant-oat-old-offline-key" : "old-offline-key")},models:[${JSON.stringify(model)}],
  streamSimple(model, context, options={}) {
   const stream = new AssistantMessageEventStream();
   queueMicrotask(async () => {
    try {
     await options.onPayload?.({cache_control:{type:"ephemeral"}}, model);
     pi.events.emit("cache-test:sent", {key:options.apiKey,nonce:options.headers["x-offline-nonce"],cap:options.maxTokens});
     const message={role:"assistant",api:model.api,provider:model.provider,model:model.id,timestamp:Date.now(),stopReason:"toolUse",content:[{type:"toolCall",id:"mock-call",name:"offline_delegate",arguments:{}}],usage:{input:0,output:1,cacheRead:200000,cacheWrite:0,totalTokens:200001,cost:{input:0,output:0.000025,cacheRead:0.1,cacheWrite:0,total:0.100025}}};
     stream.push({type:"done",reason:"toolUse",message});stream.end(message);
    } catch(error) { throw error; }
   });
   return stream;
  }
 });
 ${
		overlay
			? `const base = builtinProviders().find(provider => provider.id === "anthropic");
 if (!base) throw new Error("Missing native Anthropic provider");
 const observedBase = { ...base, streamSimple(model, context, options) {
  return base.streamSimple(model, context, { ...options, fetch: async (...args) => {
   try { return await options.fetch(...args); }
   catch (error) { pi.events.emit("cache-test:transport-error", String(error)); throw error; }
  } });
 } };
 pi.registerProvider("anthropic", createAnthropicStreamOverlay(observedBase));`
			: ""
 }
 if (process.argv.includes("--cache-offline-smoke")) {
  const fetchSpy = offlineClock.method(globalThis, "fetch");
  const sent = [];
  pi.events.on("cache-test:sent", request => sent.push(request));
  pi.on("before_agent_start", () => { offlineClock.timers.enable({apis:["Date","setTimeout"],now:0}); });
  pi.on("agent_settled", async () => {
   offlineClock.timers.tick(270000);
   for(let n=0;n<10;n++) await new Promise(done=>setImmediate(done));
   assert.equal(sent.length,2);
   assert.equal(sent[1].cap,1);
   assert.equal(sent[1].nonce,"2");
   assert.equal(fetchSpy.mock.callCount(),0,"the offline smoke must not reach the network");
   pi.events.emit("cache-test:close",{});
   offlineClock.timers.reset();
   process.stdout.write("PASS bundled CLI offline cache replay\\n");
  });
 }
}
`,
	);

	const settings = sdk.SettingsManager.inMemory({
		cacheWarming: "streaming",
		retry: { enabled: false },
		compaction: { enabled: false },
		defaultTools: [],
	});

	const loader = new sdk.DefaultResourceLoader({
		cwd: dir,
		agentDir: dir,
		settingsManager: settings,
		eventBus: events,
		noExtensions: true,
		additionalExtensionPaths: [extension],
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		systemPrompt: "Offline test.",
	});

	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);

	const runtime = await sdk.ModelRuntime.create({
		authPath: join(dir, "auth.json"),
		modelsPath: null,
		modelsStorePath: join(dir, "models-store.json"),
		allowModelNetwork: false,
		refreshOnCreate: false,
	});

	const manager = sdk.SessionManager.inMemory(dir);
	manager.appendCustomMessageEntry("subagent_result", "Earlier child result", false, {});
	({ session } = await sdk.createAgentSession({
		cwd: dir,
		agentDir: dir,
		modelRuntime: runtime,
		model,
		thinkingLevel: "off",
		tools: ["offline_delegate"],
		resourceLoader: loader,
		sessionManager: manager,
		settingsManager: settings,
	}));
	await session.bindExtensions({
		mode: "tui",
		onError: (error) => errors.push(error.error),
		uiContext: {
			...session.extensionRunner.createContext().ui,
			setStatus: (_key, value) => {
				statuses.push(value);
			},
		},
	});
	mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
	await session.prompt("Delegate.");
	assert.equal(session.isIdle, true);
	assert.equal(
		calls.length,
		1,
		JSON.stringify({
			errors,
			transportErrors,
			lastError: session.messages.at(-1)?.errorMessage,
		}),
	);
	await runtime.setRuntimeApiKey(provider, freshKey);

	const longRetention = overlay && JSON.stringify(wireBodies[0]).includes('"ttl":"1h"');

	mock.timers.tick(longRetention ? 3_240_000 : 270_000);

	for (let i = 0; i < 10; i++) {
		// oxlint-disable-next-line no-await-in-loop -- each turn must run before the next so queued callbacks settle in order
		await new Promise((done) => setImmediate(done));
	}

	assert.equal(
		calls.length,
		2,
		JSON.stringify({
			statuses,
			errors,
			headers,
			payloads,
			streamWrapped: sdk.ModelRuntime.prototype.streamSimple !== originalStream,
			emitWrapped: sdk.ExtensionRunner.prototype.emit !== originalEmit,
		}),
	);
	assert.deepEqual(calls[1], { key: freshKey, nonce: "2", cap: 1 });
	assert.equal(headers, 2);
	assert.equal(payloads, 2);
	assert.equal(tools, 1);
	assert.equal(
		manager
			.getBranch()
			.filter(
				(entry) =>
					(entry.type === "usage" && entry.kind === "cache_warm") ||
					(entry.type === "custom" && entry.customType === "subagent_cache_warm_usage"),
			).length,
		1,
	);
	events.emit("cache-test:close", {});
	assert.equal(sdk.ModelRuntime.prototype.streamSimple, originalStream);
	assert.equal(sdk.ExtensionRunner.prototype.emit, originalEmit);
	assert.deepEqual(errors, []);
	assert.deepEqual(
		fetchSpy.mock.calls.map((call) => new URL(new Request(call.arguments[0], call.arguments[1]).url).origin),
		overlay ? calls.map(() => baseUrl) : [],
		"requests reach only the local fixture server",
	);
	console.log(
		`PASS Pi ${sdk.VERSION}${overlay ? ` + Claude overlay (${longRetention ? "long" : "short"} retention)` : ""}: file-loaded adapter, fresh auth, dynamic headers, payload hooks, usage and cleanup; no network calls.`,
	);

	if (!overlay) {
		const cli = spawnSync(
			process.execPath,
			[
				join(sdk.getPackageDir(), "dist/bundle/cli.js"),
				"--no-extensions",
				"-e",
				extension,
				"--no-skills",
				"--no-prompt-templates",
				"--no-context-files",
				"--no-approve",
				"--system-prompt",
				"Offline test.",
				"--provider",
				provider,
				"--model",
				model.id,
				"--tools",
				"offline_delegate",
				"--cache-offline-smoke",
				"-p",
				"Delegate.",
			],
			{
				cwd: dir,
				encoding: "utf8",
				timeout: 45_000,
				env: {
					PATH: process.env.PATH,
					HOME: dir,
					PI_CODING_AGENT_DIR: dir,
					PI_OFFLINE: "1",
					TERM: "dumb",
				},
			},
		);

		assert.equal(cli.status, 0, cli.stderr);
		assert.match(`${cli.stdout}\n${cli.stderr}`, /^PASS bundled CLI offline cache replay$/m);
		console.log(`PASS Pi ${sdk.VERSION}: bundled CLI, no skills, minimal prompt, mock provider only.`);
	}
} finally {
	close();
	session?.dispose();
	mock.timers.reset();
	fetchSpy.mock.restore();
	server?.close();
	await rm(dir, { recursive: true, force: true });
}
