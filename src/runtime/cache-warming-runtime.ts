import * as nodeModule from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type Api,
	type AssistantMessage,
	type Context,
	getCacheWarmingDelayMs,
	getPromptCacheTtlMs,
	isCacheWarmingReplayable,
	type Model,
	type ModelsSimpleStreamOptions,
	type SimpleStreamOptions,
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

export interface NativeCachePolicy {
	getCacheWarmingDelayMs: (ttlMs: number) => number | undefined;
	getPromptCacheTtlMs: (model: Model<Api>, options: SimpleStreamOptions) => number | undefined;
	isReplayable: (model: Model<Api>, options: SimpleStreamOptions) => boolean;
}

export interface NativeCacheSupport extends NativeCachePolicy {
	formatCacheWarmingUsage: (totalCost: number) => string;
	getProviderEnvValue: (name: string, env?: Record<string, string>) => string | undefined;
	ThemedText: new (build: () => string, paddingX?: number, paddingY?: number) => Component;
	getCacheWarmingMode: (settings: Settings) => "off" | "streaming" | "idle";
	showCacheWarmingNotices: (settings: Settings) => boolean;
}

export type NativeCacheCompatibility =
	| { kind: "supported"; native: NativeCacheSupport }
	| { kind: "unsupported"; reason: string };

const CALLABLE_SCHEMA = Type.Function([], Type.Unknown());

const OPTIONAL_NUMBER_SCHEMA = Type.Union([Type.Number(), Type.Undefined()]);

const CACHE_MODULE_SCHEMA = Type.Object({
	formatCacheWarmingUsage: Type.Function([Type.Number(), Type.Unknown()], Type.String()),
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

const SETTINGS_PROTOTYPE_SCHEMA = Type.Object({ getCacheWarmingMode: CALLABLE_SCHEMA });

const NOTICES_SETTINGS_SCHEMA = Type.Object({
	getNotices: Type.Function([], Type.Object({ cacheWarming: Type.Boolean() })),
});

const LEGACY_NOTICE_SETTINGS_SCHEMA = Type.Object({ getShowCacheMissNotices: Type.Function([], Type.Boolean()) });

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

type HelperModule<T> = { kind: "loaded"; value: T } | HelperModuleFailure;

interface HelperModuleFailure {
	readonly kind: "unavailable";
	readonly reason: string;
}

function unavailable(reason: string) {
	return { kind: "unavailable", reason } satisfies HelperModuleFailure;
}

interface CacheHelperModule {
	formatCacheWarmingUsage: (totalCost: number, note?: string) => string;
}

interface CacheHelperModules {
	cache: CacheHelperModule;
	ui: { ThemedText: NativeCacheSupport["ThemedText"] };
}

function loadCacheHelperModules(packageDir: string, nativeRequire: ReturnType<typeof nodeModule.createRequire>) {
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

	const loaded: HelperModule<CacheHelperModules> = { kind: "loaded", value: { cache, ui } };

	return loaded;
}

function loadProviderEnvHelper(packageDir: string, nativeRequire: ReturnType<typeof nodeModule.createRequire>) {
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

	return { kind: "loaded", value: env } satisfies HelperModule<{
		getProviderEnvValue: NativeCacheSupport["getProviderEnvValue"];
	}>;
}

type SettingsBeforePi161 = Settings & { readonly showCacheMissNotices?: boolean };

const LEGACY_NOTICES_SHOWN: SettingsBeforePi161 = { showCacheMissNotices: true };

const LEGACY_NOTICES_HIDDEN: SettingsBeforePi161 = { showCacheMissNotices: false };

interface NoticeProbeSettings {
	readonly shown: Settings;
	readonly hidden: Settings;
}

interface WarmingNoticeSetting {
	readonly showCacheWarmingNotices: NativeCacheSupport["showCacheWarmingNotices"];
	readonly probe: NoticeProbeSettings;
}

function warmingNoticeSetting() {
	if (Value.Check(NOTICES_SETTINGS_SCHEMA, SettingsManager.prototype)) {
		return {
			showCacheWarmingNotices: (settings) => {
				const manager = SettingsManager.inMemory(settings);

				return Value.Check(NOTICES_SETTINGS_SCHEMA, manager) && manager.getNotices().cacheWarming;
			},
			probe: {
				shown: { notices: { cacheWarming: true, cacheMisses: false } },
				hidden: { notices: { cacheWarming: false, cacheMisses: true } },
			},
		} satisfies WarmingNoticeSetting;
	}

	if (Value.Check(LEGACY_NOTICE_SETTINGS_SCHEMA, SettingsManager.prototype)) {
		return {
			showCacheWarmingNotices: (settings) => {
				const manager = SettingsManager.inMemory(settings);

				return Value.Check(LEGACY_NOTICE_SETTINGS_SCHEMA, manager) && manager.getShowCacheMissNotices();
			},
			probe: { shown: LEGACY_NOTICES_SHOWN, hidden: LEGACY_NOTICES_HIDDEN },
		} satisfies WarmingNoticeSetting;
	}

	return undefined;
}

function nativeSettingsAdapters() {
	const notice =
		Value.Check(CALLABLE_SCHEMA, SettingsManager) &&
		Value.Check(CALLABLE_SCHEMA, Object.getOwnPropertyDescriptor(SettingsManager, "inMemory")?.value) &&
		Value.Check(SETTINGS_PROTOTYPE_SCHEMA, SettingsManager.prototype)
			? warmingNoticeSetting()
			: undefined;

	if (!notice) return unavailable("Pi's cache settings accessors are unavailable.");

	return {
		kind: "loaded",
		value: {
			adapters: {
				getCacheWarmingMode: (settings: Settings) => SettingsManager.inMemory(settings).getCacheWarmingMode(),
				showCacheWarmingNotices: notice.showCacheWarmingNotices,
			},
			noticeProbe: notice.probe,
		},
	} satisfies HelperModule<{
		adapters: Pick<NativeCacheSupport, "getCacheWarmingMode" | "showCacheWarmingNotices">;
		noticeProbe: NoticeProbeSettings;
	}>;
}

export function loadNativeCacheSupport() {
	try {
		// WARNING: use Node's loader, not Jiti: Pi's root alias also matches pi-ai subpaths inside this helper, which would then resolve beneath compat.js.
		const nativeRequire = nodeModule.createRequire(import.meta.url);
		const packageDir = getPackageDir();

		const modules = loadCacheHelperModules(packageDir, nativeRequire);

		if (modules.kind === "unavailable")
			return { kind: "unsupported", reason: modules.reason } satisfies NativeCacheCompatibility;

		const envHelper = loadProviderEnvHelper(packageDir, nativeRequire);

		if (envHelper.kind === "unavailable")
			return { kind: "unsupported", reason: envHelper.reason } satisfies NativeCacheCompatibility;

		const settings = nativeSettingsAdapters();

		if (settings.kind === "unavailable")
			return { kind: "unsupported", reason: settings.reason } satisfies NativeCacheCompatibility;

		const native: NativeCacheSupport = {
			getCacheWarmingDelayMs,
			getPromptCacheTtlMs,
			isReplayable: isCacheWarmingReplayable,
			formatCacheWarmingUsage: (totalCost) => modules.value.cache.formatCacheWarmingUsage(totalCost),
			ThemedText: modules.value.ui.ThemedText,
			getProviderEnvValue: envHelper.value.getProviderEnvValue,
			...settings.value.adapters,
		};

		return (
			probeNativeCacheSupport(native, settings.value.noticeProbe)
				? { kind: "supported", native }
				: { kind: "unsupported", reason: "Pi's cache helper contracts changed." }
		) satisfies NativeCacheCompatibility;
	} catch {
		return {
			kind: "unsupported",
			reason: "Pi's native cache helpers could not be loaded or verified.",
		} satisfies NativeCacheCompatibility;
	}
}

interface NativeCacheProbe {
	readonly name: string;
	readonly holds: (native: NativeCacheSupport, harness: ProbeHarness) => boolean;
}

interface ProbeHarness {
	readonly model: Model<Api>;
	readonly text: InstanceType<NativeCacheSupport["ThemedText"]>;
	readonly notices: NoticeProbeSettings;
}

function probeHarness(native: NativeCacheSupport, notices: NoticeProbeSettings) {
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

	return { model, text: new native.ThemedText(() => "probe", 1, 0), notices } satisfies ProbeHarness;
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
		holds: (native) => Value.Check(STRING_SCHEMA, native.formatCacheWarmingUsage(0)),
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
		name: "cache warming notices follow their setting",
		holds: (native, { notices }) =>
			native.showCacheWarmingNotices(notices.shown) && !native.showCacheWarmingNotices(notices.hidden),
	},
];

function probeNativeCacheSupport(native: NativeCacheSupport, notices: NoticeProbeSettings) {
	const harness = probeHarness(native, notices);

	return NATIVE_CACHE_PROBES.every((probe) => probe.holds(native, harness));
}

export interface CacheRuntimeRequest {
	readonly runtime: ModelRuntime;
	readonly model: Model<Api>;
	readonly context: Context;
	readonly options: ModelsSimpleStreamOptions;
}

interface CacheRuntimeObservation {
	readonly options: ModelsSimpleStreamOptions;
	complete(message: AssistantMessage): void | Promise<void>;
}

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

function registry() {
	const stored = Object.getOwnPropertyDescriptor(globalThis, BRIDGES)?.value;

	if (stored instanceof WeakMap) return stored;

	const bridges = new WeakMap<object, Bridge>();
	Reflect.set(globalThis, BRIDGES, bridges);

	return bridges;
}

interface HostMethods {
	emit: ExtensionRunner["emit"];
	streamSimple: ModelRuntime["streamSimple"];
}

export interface CacheRuntimeHosts {
	readonly ExtensionRunner: { readonly prototype: ExtensionRunner };
	readonly ModelRuntime: { readonly prototype: ModelRuntime };
}

const PI_HOSTS: CacheRuntimeHosts = { ExtensionRunner, ModelRuntime };

function installBridge(hosts: CacheRuntimeHosts, { emit: originalEmit, streamSimple: originalStream }: HostMethods) {
	const clients = new Set<CacheRuntimeObserver>();

	const runners = new WeakMap<ExtensionContext["sessionManager"], ExtensionRunner>();

	const emit: ExtensionRunner["emit"] = function <TEvent extends Parameters<ExtensionRunner["emit"]>[0]>(
		this: ExtensionRunner,
		event: TEvent,
	) {
		if (event.type === "session_start") {
			try {
				runners.set(this.createContext().sessionManager, this);
			} catch {}
		}

		return originalEmit.bind(this)(event);
	};

	const stream: ModelRuntime["streamSimple"] = function (this: ModelRuntime, model, context, options) {
		const { observation, owner } = observeClients(clients, this, model, context, options);

		const response = originalStream.call(this, model, context, observation?.options ?? options);

		if (observation && owner) return tapStreamResult(observation, owner, response);

		return response;
	};

	hosts.ExtensionRunner.prototype.emit = emit;
	hosts.ModelRuntime.prototype.streamSimple = stream;

	return { clients, runners, emit, stream, originalEmit, originalStream } satisfies Bridge;
}

function stopObserver(observer: CacheRuntimeObserver) {
	try {
		observer.fail();
	} catch {}
}

interface ObservedRequest {
	observation?: CacheRuntimeObservation;
	owner?: CacheRuntimeObserver;
}

function observeClients(
	clients: Set<CacheRuntimeObserver>,
	runtime: ModelRuntime,
	model: Model<Api>,
	context: Context,
	options: ModelsSimpleStreamOptions | undefined,
) {
	if (!options) return {} satisfies ObservedRequest;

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

	return { observation, owner } satisfies ObservedRequest;
}

function tapStreamResult(
	observation: CacheRuntimeObservation,
	owner: CacheRuntimeObserver,
	response: ReturnType<ModelRuntime["streamSimple"]>,
) {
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

function hostPrototypesRecognized(hosts: CacheRuntimeHosts) {
	return (
		Value.Check(EXTENSION_RUNNER_PROTOTYPE_SCHEMA, hosts.ExtensionRunner?.prototype) &&
		Value.Check(MODEL_RUNTIME_PROTOTYPE_SCHEMA, hosts.ModelRuntime?.prototype)
	);
}

function writableHostDescriptors(hosts: CacheRuntimeHosts) {
	const emitDescriptor = Object.getOwnPropertyDescriptor(hosts.ExtensionRunner.prototype, "emit");
	const streamDescriptor = Object.getOwnPropertyDescriptor(hosts.ModelRuntime.prototype, "streamSimple");

	if (emitDescriptor?.writable !== true || streamDescriptor?.writable !== true) return undefined;

	return { emit: emitDescriptor.value, streamSimple: streamDescriptor.value } satisfies HostMethods | undefined;
}

export function observeCacheRuntime(observer: CacheRuntimeObserver, hosts = PI_HOSTS) {
	if (!hostPrototypesRecognized(hosts)) return undefined;

	const methods = writableHostDescriptors(hosts);

	if (!methods) return undefined;

	const runnerPrototype = hosts.ExtensionRunner.prototype;
	const runtimePrototype = hosts.ModelRuntime.prototype;
	const bridges = registry();
	let bridge = bridges.get(runtimePrototype);

	if (!bridge) {
		bridge = installBridge(hosts, methods);
		bridges.set(runtimePrototype, bridge);
	}

	const owned = bridge;
	owned.clients.add(observer);
	let disposed = false;

	return {
		runner(ctx: ExtensionContext) {
			return owned.runners.get(ctx.sessionManager);
		},
		intact() {
			return !disposed && runnerPrototype.emit === owned.emit && runtimePrototype.streamSimple === owned.stream;
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			owned.clients.delete(observer);

			if (owned.clients.size !== 0) return;

			if (runnerPrototype.emit === owned.emit) runnerPrototype.emit = owned.originalEmit;

			if (runtimePrototype.streamSimple === owned.stream) runtimePrototype.streamSimple = owned.originalStream;
			bridges.delete(runtimePrototype);
		},
	};
}
