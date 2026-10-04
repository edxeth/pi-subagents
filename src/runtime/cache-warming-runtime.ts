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

const BRIDGES = Symbol.for("pi-subagents/cache-runtime-bridges/v1");
type Settings = ReturnType<ExtensionAPI["getSettings"]>;

/** Native pure helpers, kept in Pi rather than copied into this extension. */
export interface NativeCachePolicy {
	getCacheWarmingDelayMs(ttlMs: number): number | undefined;
	getPromptCacheTtlMs(
		model: Model<Api>,
		options: SimpleStreamOptions,
	): number | undefined;
	isReplayable(model: Model<Api>, options: SimpleStreamOptions): boolean;
}

/** Native request-policy and notice primitives, not extension copies of their implementations. */
export interface NativeCacheSupport extends NativeCachePolicy {
	formatCacheWarmingUsage(entry: { usage: Usage; note?: string }): string;
	getProviderEnvValue(
		name: string,
		env?: Record<string, string>,
	): string | undefined;
	ThemedText: new (
		build: () => string,
		paddingX?: number,
		paddingY?: number,
	) => Component;
	getCacheWarmingMode(settings: Settings): "off" | "streaming" | "idle";
	showCacheWarmingNotices(settings: Settings): boolean;
}

/** Capability result: versions are not allowlisted, but mixed installs and incompatible APIs are rejected. */
export type NativeCacheCompatibility =
	| { kind: "supported"; native: NativeCacheSupport }
	| { kind: "unsupported"; reason: string };

/** Probe the actual installed helpers instead of inferring compatibility from a patch number. */
export function loadNativeCacheSupport(): NativeCacheCompatibility {
	try {
		// Use Node's loader, not Jiti: Pi's root alias also matches pi-ai subpaths
		// inside this helper, which would otherwise resolve beneath compat.js.
		const nativeRequire = nodeModule.createRequire(import.meta.url);
		const packageDir = getPackageDir();
		const manifest: unknown = nativeRequire(join(packageDir, "package.json"));
		if (
			!manifest ||
			typeof manifest !== "object" ||
			!("version" in manifest) ||
			manifest.version !== VERSION
		)
			return {
				kind: "unsupported",
				reason:
					"The running Pi version and installed helper files do not match.",
			};
		const module: unknown = nativeRequire(
			join(packageDir, "dist/core/cache-warmer.js"),
		);
		if (
			!module ||
			typeof module !== "object" ||
			!("getCacheWarmingDelayMs" in module) ||
			typeof module.getCacheWarmingDelayMs !== "function" ||
			!("getPromptCacheTtlMs" in module) ||
			typeof module.getPromptCacheTtlMs !== "function" ||
			!("isReplayable" in module) ||
			typeof module.isReplayable !== "function" ||
			!("formatCacheWarmingUsage" in module) ||
			typeof module.formatCacheWarmingUsage !== "function"
		)
			return {
				kind: "unsupported",
				reason: "Pi's cache helper interfaces are unavailable.",
			};
		const ui: unknown = nativeRequire(
			join(packageDir, "dist/modes/interactive/components/themed-text.js"),
		);
		if (
			!ui ||
			typeof ui !== "object" ||
			!("ThemedText" in ui) ||
			typeof ui.ThemedText !== "function"
		)
			return {
				kind: "unsupported",
				reason: "Pi's native notice component is unavailable.",
			};
		if (typeof nodeModule.findPackageJSON !== "function")
			return {
				kind: "unsupported",
				reason: "The Node package resolver is unavailable.",
			};
		const aiManifest = nodeModule.findPackageJSON(
			"@earendil-works/pi-ai",
			pathToFileURL(join(packageDir, "package.json")),
		);
		if (!aiManifest)
			return {
				kind: "unsupported",
				reason: "Pi's provider helpers could not be located.",
			};
		const env: unknown = nativeRequire(
			join(dirname(aiManifest), "dist/utils/provider-env.js"),
		);
		if (
			!env ||
			typeof env !== "object" ||
			!("getProviderEnvValue" in env) ||
			typeof env.getProviderEnvValue !== "function"
		)
			return {
				kind: "unsupported",
				reason: "Pi's provider environment helper is unavailable.",
			};
		if (
			typeof SettingsManager?.inMemory !== "function" ||
			typeof SettingsManager.prototype.getCacheWarmingMode !== "function" ||
			typeof SettingsManager.prototype.getShowCacheMissNotices !== "function"
		)
			return {
				kind: "unsupported",
				reason: "Pi's cache settings accessors are unavailable.",
			};
		// SAFETY: Callable shapes were checked above; the bounded probes below
		// check their data contracts before anything can schedule a provider call.
		const native = {
			...module,
			ThemedText: ui.ThemedText,
			getProviderEnvValue: env.getProviderEnvValue,
			getCacheWarmingMode: (settings: Settings) =>
				SettingsManager.inMemory(settings).getCacheWarmingMode(),
			showCacheWarmingNotices: (settings: Settings) =>
				SettingsManager.inMemory(settings).getShowCacheMissNotices(),
		} as NativeCacheSupport;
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

function probeNativeCacheSupport(native: NativeCacheSupport): boolean {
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
	const text = new native.ThemedText(() => "probe", 1, 0);
	return (
		native.getCacheWarmingDelayMs(300_000) === 270_000 &&
		native.getCacheWarmingDelayMs(10_000) === undefined &&
		native.getPromptCacheTtlMs(model, { cacheRetention: "short" }) ===
			300_000 &&
		native.getPromptCacheTtlMs(model, { cacheRetention: "long" }) ===
			3_600_000 &&
		native.getPromptCacheTtlMs(model, { cacheRetention: "none" }) ===
			undefined &&
		!native.isReplayable(model, { reasoning: "high" }) &&
		native.isReplayable(
			{ ...model, compat: { forceAdaptiveThinking: true } },
			{ reasoning: "high" },
		) &&
		native.getProviderEnvValue("PI_CACHE_RETENTION", {
			PI_CACHE_RETENTION: "long",
		}) === "long" &&
		typeof native.formatCacheWarmingUsage({ usage }) === "string" &&
		typeof text.invalidate === "function" &&
		text.render(20).every((line) => typeof line === "string") &&
		native.getCacheWarmingMode({ cacheWarming: "streaming" }) === "streaming" &&
		native.getCacheWarmingMode({ cacheWarming: "off" }) === "off" &&
		native.showCacheWarmingNotices({ showCacheMissNotices: true }) &&
		!native.showCacheWarmingNotices({ showCacheMissNotices: false })
	);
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
	const stored: unknown = Reflect.get(globalThis, BRIDGES);
	if (stored instanceof WeakMap) {
		// SAFETY: This versioned symbol is owned only by this module, including
		// copies loaded by Jiti on reload. Entries are keyed by the host prototype.
		return stored as WeakMap<object, Bridge>;
	}
	const bridges = new WeakMap<object, Bridge>();
	Reflect.set(globalThis, BRIDGES, bridges);
	return bridges;
}

function installBridge(): Bridge {
	const originalEmit = ExtensionRunner.prototype.emit;
	const originalStream = ModelRuntime.prototype.streamSimple;
	const clients = new Set<CacheRuntimeObserver>();
	const runners = new WeakMap<
		ExtensionContext["sessionManager"],
		ExtensionRunner
	>();
	// SAFETY: The original generic method receives the exact event and its
	// result is returned unchanged; Function.call loses that conditional type.
	const emit = function (
		this: ExtensionRunner,
		event: Parameters<ExtensionRunner["emit"]>[0],
	) {
		if (event.type === "session_start") {
			try {
				runners.set(this.createContext().sessionManager, this);
			} catch {
				/* Ordinary dispatch still owns its errors. */
			}
		}
		return originalEmit.call(this, event);
	} as ExtensionRunner["emit"];
	const stream: ModelRuntime["streamSimple"] = function (
		this: ModelRuntime,
		model,
		context,
		options,
	) {
		let observation: CacheRuntimeObservation | undefined;
		let owner: CacheRuntimeObserver | undefined;
		if (options) {
			for (const client of clients) {
				try {
					observation = client.request({
						runtime: this,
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
		}
		const response = originalStream.call(
			this,
			model,
			context,
			observation?.options ?? options,
		);
		if (observation && owner) {
			if (typeof response?.result !== "function") {
				stopObserver(owner);
				return response;
			}
			const captured = observation;
			const observer = owner;
			void response
				.result()
				.then((message) => captured.complete(message))
				.catch(() => stopObserver(observer));
		}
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

/**
 * Acquire one reversible lease on the host methods. Pi's extension loader aliases
 * the package root to its own exported classes, including in bundled runtimes.
 * No private fields are read and no installed files are changed.
 */
export function observeCacheRuntime(observer: CacheRuntimeObserver) {
	if (
		typeof ExtensionRunner?.prototype?.emit !== "function" ||
		typeof ModelRuntime?.prototype?.streamSimple !== "function" ||
		typeof ExtensionRunner?.prototype?.createContext !== "function" ||
		typeof ExtensionRunner?.prototype?.emitCacheWarmingDecision !==
			"function" ||
		typeof ExtensionRunner?.prototype?.onError !== "function"
	)
		return undefined;
	if (
		Object.getOwnPropertyDescriptor(ExtensionRunner.prototype, "emit")
			?.writable !== true ||
		Object.getOwnPropertyDescriptor(ModelRuntime.prototype, "streamSimple")
			?.writable !== true
	)
		return undefined;
	const bridges = registry();
	let bridge = bridges.get(ModelRuntime.prototype);
	if (!bridge) {
		bridge = installBridge();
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
			if (ExtensionRunner.prototype.emit === owned.emit)
				ExtensionRunner.prototype.emit = owned.originalEmit;
			if (ModelRuntime.prototype.streamSimple === owned.stream)
				ModelRuntime.prototype.streamSimple = owned.originalStream;
			bridges.delete(ModelRuntime.prototype);
		},
	};
}
