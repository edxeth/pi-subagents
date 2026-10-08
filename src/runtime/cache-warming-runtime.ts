import * as nodeModule from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type {
	Api,
	AssistantMessage,
	Context,
	Model,
	ModelsSimpleStreamOptions,
	SimpleStreamOptions,
	Usage,
} from "@earendil-works/pi-ai";
import {
	type ExtensionAPI,
	type ExtensionContext,
	ExtensionRunner,
	getPackageDir,
	ModelRuntime,
	SettingsManager,
	VERSION,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { Value } from "typebox/value";

const BRIDGES = Symbol.for("pi-subagents/cache-runtime-bridges/v1");

type Settings = ReturnType<ExtensionAPI["getSettings"]>;

/** Native pure helpers, kept in Pi rather than copied into this extension. */
export interface NativeCachePolicy {
	getCacheWarmingDelayMs: (ttlMs: number) => number | undefined;
	getPromptCacheTtlMs: (model: Model<Api>, options: SimpleStreamOptions) => number | undefined;
	isReplayable: (model: Model<Api>, options: SimpleStreamOptions) => boolean;
}

/** Native request-policy and notice primitives, not extension copies of their implementations. */
export interface NativeCacheSupport extends NativeCachePolicy {
	formatCacheWarmingUsage: (entry: { usage: Usage; note?: string }) => string;
	getProviderEnvValue: (name: string, env?: Record<string, string>) => string | undefined;
	ThemedText: new (build: () => string, paddingX?: number, paddingY?: number) => Component;
	getCacheWarmingMode: (settings: Settings) => "off" | "streaming" | "idle";
	showCacheWarmingNotices: (settings: Settings) => boolean;
}

/** Capability result: versions are not allowlisted, but mixed installs and incompatible APIs are rejected. */
export type NativeCacheCompatibility =
	| { kind: "supported"; native: NativeCacheSupport }
	| { kind: "unsupported"; reason: string };

/**
 * Schemas for the native helper modules. `Type.Function` and `Type.Constructor`
 * prove only that a value is callable: the declared parameter and return types
 * are contracts that `probeNativeCacheSupport` exercises with real calls before
 * any helper is trusted.
 */
const CALLABLE_SCHEMA = Type.Function([], Type.Unknown());

const OPTIONAL_NUMBER_SCHEMA = Type.Union([Type.Number(), Type.Undefined()]);

const CACHE_MODULE_SCHEMA = Type.Object({
	getCacheWarmingDelayMs: Type.Function([Type.Number()], OPTIONAL_NUMBER_SCHEMA),
	getPromptCacheTtlMs: Type.Function([Type.Unknown(), Type.Unknown()], OPTIONAL_NUMBER_SCHEMA),
	isReplayable: Type.Function([Type.Unknown(), Type.Unknown()], Type.Boolean()),
	formatCacheWarmingUsage: Type.Function([Type.Unknown()], Type.String()),
});

const THEMED_TEXT_MODULE_SCHEMA = Type.Object({
	ThemedText: Type.Constructor(
		[Type.Function([], Type.String()), OPTIONAL_NUMBER_SCHEMA, OPTIONAL_NUMBER_SCHEMA],
		Type.Object({
			render: Type.Function([Type.Number()], Type.Array(Type.String())),
			invalidate: CALLABLE_SCHEMA,
		}),
	),
});

const PROVIDER_ENV_MODULE_SCHEMA = Type.Object({
	getProviderEnvValue: Type.Function([Type.String(), Type.Unknown()], Type.Union([Type.String(), Type.Undefined()])),
});

const NODE_MODULE_SCHEMA = Type.Object({ findPackageJSON: CALLABLE_SCHEMA });

const PACKAGE_MANIFEST_SCHEMA = Type.Object({ version: Type.Literal(VERSION) });

const SETTINGS_PROTOTYPE_SCHEMA = Type.Object({
	getCacheWarmingMode: CALLABLE_SCHEMA,
	getShowCacheMissNotices: CALLABLE_SCHEMA,
});

const EXTENSION_RUNNER_PROTOTYPE_SCHEMA = Type.Object({
	emit: CALLABLE_SCHEMA,
	createContext: CALLABLE_SCHEMA,
	emitCacheWarmingDecision: CALLABLE_SCHEMA,
	onError: CALLABLE_SCHEMA,
});

const MODEL_RUNTIME_PROTOTYPE_SCHEMA = Type.Object({ streamSimple: CALLABLE_SCHEMA });

const STREAM_RESULT_SCHEMA = Type.Object({ result: CALLABLE_SCHEMA });

const RENDERABLE_SCHEMA = Type.Object({ invalidate: CALLABLE_SCHEMA });

const STRING_LIST_SCHEMA = Type.Array(Type.String());

const STRING_SCHEMA = Type.String();

const UNSUPPORTED_MISMATCH = "The running Pi version and installed helper files do not match.";

/** A loaded helper, or the operator-facing reason it cannot be trusted. */
type HelperModule<T> = { kind: "loaded"; value: T } | HelperModuleFailure;

interface HelperModuleFailure {
	readonly kind: "unavailable";
	readonly reason: string;
}

function unavailable(reason: string): HelperModuleFailure {
	return { kind: "unavailable", reason };
}

/** The cache-helper members the warmer calls; schema checks run before any call. */
interface CacheHelperModule {
	getCacheWarmingDelayMs: (ttlMs: number) => number | undefined;
	getPromptCacheTtlMs: (model: Model<Api>, options: SimpleStreamOptions) => number | undefined;
	isReplayable: (model: Model<Api>, options: SimpleStreamOptions) => boolean;
	formatCacheWarmingUsage: (entry: { usage: Usage; note?: string }) => string;
}

interface CacheHelperModules {
	cache: CacheHelperModule;
	ui: { ThemedText: NativeCacheSupport["ThemedText"] };
}

/** Pi's manifest, cache helper and notice component, checked in that order. */
function loadCacheHelperModules(
	packageDir: string,
	nativeRequire: ReturnType<typeof nodeModule.createRequire>,
): HelperModule<CacheHelperModules> {
	const manifest = nativeRequire(join(packageDir, "package.json"));

	if (!Value.Check(PACKAGE_MANIFEST_SCHEMA, manifest)) return unavailable(UNSUPPORTED_MISMATCH);

	const cache = nativeRequire(join(packageDir, "dist/core/cache-warmer.js"));

	if (!Value.Check(CACHE_MODULE_SCHEMA, cache)) {
		return unavailable("Pi's cache helper interfaces are unavailable.");
	}

	const ui = nativeRequire(join(packageDir, "dist/modes/interactive/components/themed-text.js"));

	if (!Value.Check(THEMED_TEXT_MODULE_SCHEMA, ui)) {
		return unavailable("Pi's native notice component is unavailable.");
	}

	return { kind: "loaded", value: { cache, ui } };
}

/** The provider-env reader, located through the installed pi-ai manifest. */
function loadProviderEnvHelper(
	packageDir: string,
	nativeRequire: ReturnType<typeof nodeModule.createRequire>,
): HelperModule<{ getProviderEnvValue: NativeCacheSupport["getProviderEnvValue"] }> {
	if (!Value.Check(NODE_MODULE_SCHEMA, nodeModule)) {
		return unavailable("The Node package resolver is unavailable.");
	}

	const aiManifest = nodeModule.findPackageJSON(
		"@earendil-works/pi-ai",
		pathToFileURL(join(packageDir, "package.json")),
	);

	if (!aiManifest) return unavailable("Pi's provider helpers could not be located.");

	const env = nativeRequire(join(dirname(aiManifest), "dist/utils/provider-env.js"));

	if (!Value.Check(PROVIDER_ENV_MODULE_SCHEMA, env)) {
		return unavailable("Pi's provider environment helper is unavailable.");
	}

	return { kind: "loaded", value: env };
}

/** The settings-backed mode and notice accessors, checked before any adapter is built. */
function nativeSettingsAdapters(): HelperModule<{
	getCacheWarmingMode: NativeCacheSupport["getCacheWarmingMode"];
	showCacheWarmingNotices: NativeCacheSupport["showCacheWarmingNotices"];
}> {
	if (
		!Value.Check(CALLABLE_SCHEMA, SettingsManager) ||
		!Value.Check(CALLABLE_SCHEMA, Object.getOwnPropertyDescriptor(SettingsManager, "inMemory")?.value) ||
		!Value.Check(SETTINGS_PROTOTYPE_SCHEMA, SettingsManager.prototype)
	) {
		return unavailable("Pi's cache settings accessors are unavailable.");
	}

	return {
		kind: "loaded",
		value: {
			getCacheWarmingMode: (settings: Settings) => SettingsManager.inMemory(settings).getCacheWarmingMode(),
			showCacheWarmingNotices: (settings: Settings) => SettingsManager.inMemory(settings).getShowCacheMissNotices(),
		},
	};
}

/** Probe the actual installed helpers instead of inferring compatibility from a patch number. */
export function loadNativeCacheSupport(): NativeCacheCompatibility {
	try {
		// Use Node's loader, not Jiti: Pi's root alias also matches pi-ai subpaths
		// inside this helper, which would otherwise resolve beneath compat.js.
		const nativeRequire = nodeModule.createRequire(import.meta.url);
		const packageDir = getPackageDir();

		const modules = loadCacheHelperModules(packageDir, nativeRequire);

		if (modules.kind === "unavailable") return { kind: "unsupported", reason: modules.reason };

		const envHelper = loadProviderEnvHelper(packageDir, nativeRequire);

		if (envHelper.kind === "unavailable") return { kind: "unsupported", reason: envHelper.reason };

		const settings = nativeSettingsAdapters();

		if (settings.kind === "unavailable") return { kind: "unsupported", reason: settings.reason };

		// The bounded probes below check the data contracts before anything can
		// schedule a provider call.
		const native: NativeCacheSupport = {
			getCacheWarmingDelayMs: modules.value.cache.getCacheWarmingDelayMs,
			getPromptCacheTtlMs: modules.value.cache.getPromptCacheTtlMs,
			isReplayable: modules.value.cache.isReplayable,
			formatCacheWarmingUsage: modules.value.cache.formatCacheWarmingUsage,
			ThemedText: modules.value.ui.ThemedText,
			getProviderEnvValue: envHelper.value.getProviderEnvValue,
			...settings.value,
		};

		return probeNativeCacheSupport(native)
			? { kind: "supported", native }
			: { kind: "unsupported", reason: "Pi's cache helper contracts changed." };
	} catch {
		return {
			kind: "unsupported",
			reason: "Pi's native cache helpers could not be loaded or verified.",
		};
	}
}

/** One named contract the native cache helper must hold for the warmer to trust it. */
interface NativeCacheProbe {
	readonly name: string;
	readonly holds: (native: NativeCacheSupport, harness: ProbeHarness) => boolean;
}

/** Fixtures the probes share: a probe model, an empty usage record, and one text node. */
interface ProbeHarness {
	readonly model: Model<Api>;
	readonly usage: Usage;
	readonly text: InstanceType<NativeCacheSupport["ThemedText"]>;
}

function probeHarness(native: NativeCacheSupport): ProbeHarness {
	const model: Model<Api> = {
		id: "cache-probe",
		name: "Cache contract probe",
		provider: "probe",
		api: "anthropic-messages",
		baseUrl: "https://invalid.example",
		reasoning: true,
		input: ["text"],
		contextWindow: 1000,
		maxTokens: 100,
		promptCache: { short: 300, long: 3600 },
		cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 },
	};

	const usage: Usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};

	return { model, usage, text: new native.ThemedText(() => "probe", 1, 0) };
}

const NATIVE_CACHE_PROBES: readonly NativeCacheProbe[] = [
	{
		name: "cache warming delay is 90% of the window",
		holds: (native) => native.getCacheWarmingDelayMs(300_000) === 270_000,
	},
	{
		name: "short windows get no warming delay",
		holds: (native) => native.getCacheWarmingDelayMs(10_000) === undefined,
	},
	{
		name: "short retention maps to the short TTL",
		holds: (native, { model }) => native.getPromptCacheTtlMs(model, { cacheRetention: "short" }) === 300_000,
	},
	{
		name: "long retention maps to the long TTL",
		holds: (native, { model }) => native.getPromptCacheTtlMs(model, { cacheRetention: "long" }) === 3_600_000,
	},
	{
		name: "none retention disables the cache",
		holds: (native, { model }) => native.getPromptCacheTtlMs(model, { cacheRetention: "none" }) === undefined,
	},
	{
		name: "high reasoning is not replayable by default",
		holds: (native, { model }) => !native.isReplayable(model, { reasoning: "high" }),
	},
	{
		name: "adaptive thinking makes high reasoning replayable",
		holds: (native, { model }) =>
			native.isReplayable({ ...model, compat: { forceAdaptiveThinking: true } }, { reasoning: "high" }),
	},
	{
		name: "environment values are surfaced",
		holds: (native) => native.getProviderEnvValue("PI_CACHE_RETENTION", { PI_CACHE_RETENTION: "long" }) === "long",
	},
	{
		name: "usage renders as a string",
		holds: (native, { usage }) => Value.Check(STRING_SCHEMA, native.formatCacheWarmingUsage({ usage })),
	},
	{
		name: "probe text is renderable",
		holds: (native, { text }) =>
			Value.Check(RENDERABLE_SCHEMA, text) && Value.Check(STRING_LIST_SCHEMA, text.render(20)),
	},
	{
		name: "streaming mode is reported",
		holds: (native) => native.getCacheWarmingMode({ cacheWarming: "streaming" }) === "streaming",
	},
	{
		name: "off mode is reported",
		holds: (native) => native.getCacheWarmingMode({ cacheWarming: "off" }) === "off",
	},
	{
		name: "cache-miss notices follow the setting",
		holds: (native) =>
			native.showCacheWarmingNotices({ showCacheMissNotices: true }) &&
			!native.showCacheWarmingNotices({ showCacheMissNotices: false }),
	},
];

function probeNativeCacheSupport(native: NativeCacheSupport): boolean {
	const harness = probeHarness(native);

	return NATIVE_CACHE_PROBES.every((probe) => probe.holds(native, harness));
}

/** Observation of an SDK request before authentication and header callbacks are consumed. */
export interface CacheRuntimeRequest {
	readonly runtime: ModelRuntime;
	readonly model: Model<Api>;
	readonly context: Context;
	readonly options: ModelsSimpleStreamOptions;
}

/** Optional instrumentation must never change the ordinary request's result or failure. */
interface CacheRuntimeObservation {
	readonly options: ModelsSimpleStreamOptions;
	complete(message: AssistantMessage): void | Promise<void>;
}

/** A session-owned observer. Returning undefined leaves other sessions and nested requests alone. */
export interface CacheRuntimeObserver {
	request(request: CacheRuntimeRequest): CacheRuntimeObservation | undefined;
	fail(): void;
}

interface Bridge {
	clients: Set<CacheRuntimeObserver>;
	runners: WeakMap<ExtensionContext["sessionManager"], ExtensionRunner>;
	emit: ExtensionRunner["emit"];
	stream: ModelRuntime["streamSimple"];
	originalEmit: ExtensionRunner["emit"];
	originalStream: ModelRuntime["streamSimple"];
}

function registry(): WeakMap<object, Bridge> {
	// This versioned symbol is owned only by this module, including copies
	// loaded by Jiti on reload. Entries are keyed by the host prototype.
	const stored = Object.getOwnPropertyDescriptor(globalThis, BRIDGES)?.value;

	if (stored instanceof WeakMap) return stored;

	const bridges = new WeakMap<object, Bridge>();
	Reflect.set(globalThis, BRIDGES, bridges);

	return bridges;
}

/** The host methods as they were before any bridge replaced them. */
interface HostMethods {
	emit: ExtensionRunner["emit"];
	streamSimple: ModelRuntime["streamSimple"];
}

function installBridge({ emit: originalEmit, streamSimple: originalStream }: HostMethods): Bridge {
	const clients = new Set<CacheRuntimeObserver>();

	const runners = new WeakMap<ExtensionContext["sessionManager"], ExtensionRunner>();

	// `bind` keeps the original generic signature; `call` would erase the
	// event-to-result relationship that callers rely on.
	const emit: ExtensionRunner["emit"] = function <TEvent extends Parameters<ExtensionRunner["emit"]>[0]>(
		this: ExtensionRunner,
		event: TEvent,
	) {
		if (event.type === "session_start") {
			try {
				runners.set(this.createContext().sessionManager, this);
			} catch {
				/* Ordinary dispatch still owns its errors. */
			}
		}

		return originalEmit.bind(this)(event);
	};

	const stream: ModelRuntime["streamSimple"] = function (this: ModelRuntime, model, context, options) {
		const { observation, owner } = observeClients(clients, this, model, context, options);

		const response = originalStream.call(this, model, context, observation?.options ?? options);

		if (observation && owner) return tapStreamResult(observation, owner, response);

		return response;
	};

	ExtensionRunner.prototype.emit = emit;
	ModelRuntime.prototype.streamSimple = stream;

	return { clients, runners, emit, stream, originalEmit, originalStream };
}

function stopObserver(observer: CacheRuntimeObserver): void {
	try {
		observer.fail();
	} catch {
		/* Optional observation must not break the real parent request. */
	}
}

/** The client that claimed the request, if any. */
interface ObservedRequest {
	observation?: CacheRuntimeObservation;
	owner?: CacheRuntimeObserver;
}

/** First observer to claim a request wins; a throwing observer is stopped, not fatal. */
function observeClients(
	clients: Set<CacheRuntimeObserver>,
	runtime: ModelRuntime,
	model: Model<Api>,
	context: Context,
	options: ModelsSimpleStreamOptions | undefined,
): ObservedRequest {
	if (!options) return {};

	let observation: CacheRuntimeObservation | undefined;
	let owner: CacheRuntimeObserver | undefined;

	for (const client of clients) {
		try {
			observation = client.request({
				runtime,
				model,
				context,
				options,
			});

			if (observation) {
				owner = client;
				break;
			}
		} catch {
			stopObserver(client);
		}
	}

	return { observation, owner };
}

/** A result that is not the expected shape stops the observer instead of being tapped. */
function tapStreamResult(
	observation: CacheRuntimeObservation,
	owner: CacheRuntimeObserver,
	response: ReturnType<ModelRuntime["streamSimple"]>,
): ReturnType<ModelRuntime["streamSimple"]> {
	if (!Value.Check(STREAM_RESULT_SCHEMA, response)) {
		stopObserver(owner);

		return response;
	}

	const captured = observation;
	const observer = owner;
	void response
		.result()
		.then((message) => captured.complete(message))
		.catch(() => stopObserver(observer));

	return response;
}

/** The host classes still expose the methods this bridge composes with. */
function hostPrototypesRecognized(): boolean {
	return (
		Value.Check(EXTENSION_RUNNER_PROTOTYPE_SCHEMA, ExtensionRunner?.prototype) &&
		Value.Check(MODEL_RUNTIME_PROTOTYPE_SCHEMA, ModelRuntime?.prototype)
	);
}

/** The owned original methods, when both host descriptors are plain writable values. */
function writableHostDescriptors(): HostMethods | undefined {
	const emitDescriptor = Object.getOwnPropertyDescriptor(ExtensionRunner.prototype, "emit");
	const streamDescriptor = Object.getOwnPropertyDescriptor(ModelRuntime.prototype, "streamSimple");

	if (emitDescriptor?.writable !== true || streamDescriptor?.writable !== true) return undefined;

	return { emit: emitDescriptor.value, streamSimple: streamDescriptor.value };
}

/**
 * Acquire one reversible lease on the host methods. Pi's extension loader aliases
 * the package root to its own exported classes, including in bundled runtimes.
 * No private fields are read and no installed files are changed.
 */
export function observeCacheRuntime(observer: CacheRuntimeObserver) {
	if (!hostPrototypesRecognized()) return undefined;

	const methods = writableHostDescriptors();

	if (!methods) return undefined;

	const bridges = registry();
	let bridge = bridges.get(ModelRuntime.prototype);

	if (!bridge) {
		bridge = installBridge(methods);
		bridges.set(ModelRuntime.prototype, bridge);
	}

	const owned = bridge;
	owned.clients.add(observer);
	let disposed = false;

	return {
		/** The captured runner invokes the real existing extension hook chains. */
		runner(ctx: ExtensionContext): ExtensionRunner | undefined {
			return owned.runners.get(ctx.sessionManager);
		},
		/** A later method replacement disables replay instead of assuming compatible composition. */
		intact(): boolean {
			return (
				!disposed &&
				ExtensionRunner.prototype.emit === owned.emit &&
				ModelRuntime.prototype.streamSimple === owned.stream
			);
		},
		/** Restore only our own wrappers; never overwrite a later extension's replacement. */
		dispose(): void {
			if (disposed) return;
			disposed = true;
			owned.clients.delete(observer);

			if (owned.clients.size !== 0) return;

			if (ExtensionRunner.prototype.emit === owned.emit) ExtensionRunner.prototype.emit = owned.originalEmit;

			if (ModelRuntime.prototype.streamSimple === owned.stream)
				ModelRuntime.prototype.streamSimple = owned.originalStream;
			bridges.delete(ModelRuntime.prototype);
		},
	};
}
