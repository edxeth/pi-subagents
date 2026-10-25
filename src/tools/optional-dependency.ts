import { createRequire } from "node:module";
import type * as TypeboxModule from "typebox";
import type * as TypeboxValueModule from "typebox/value";

const require = createRequire(import.meta.url);

/** The parts of a module-resolution failure this boundary reads. Bun surfaces plain objects with only `message`. */
export interface ModuleResolutionFailure {
	code?: string;
	message?: string;
}

/** The typebox surface this package consumes, loaded without static imports. */
export interface OptionalTypebox {
	Type: typeof TypeboxModule.Type;
	Value: typeof TypeboxValueModule;
}

/** Recognize Node errors and Bun ResolveMessage objects without treating unrelated thrown values as absence. */
export function isMissingOptionalDependency(error: ModuleResolutionFailure, id: string): boolean {
	const message = error.message ?? "";

	return (
		(error.code === "MODULE_NOT_FOUND" || error.code == null) &&
		(message.includes("Cannot find module") || message.includes("Cannot find package")) &&
		message.includes(id)
	);
}

/**
 * Load `typebox` without a static import: the child must keep working, with a
 * plain JSON-schema fallback in the tool registrars, when the package cannot
 * be resolved. Returns null only for a missing package; any other load error
 * propagates. Once the package root has resolved, a broken `typebox/value`
 * entry is a partially broken install, not absence — that error propagates so
 * it stays loud. Nothing in this module's import graph may import `typebox`
 * statically, or the fallback could never run.
 */
export function loadOptionalTypebox(): OptionalTypebox | null {
	let typeboxRoot: OptionalTypebox["Type"];

	try {
		typeboxRoot = require("typebox").Type;
	} catch (error) {
		// Bun throws ResolveMessage objects rather than Error instances. Parse that native boundary
		// here, while preserving arbitrary failures from evaluating a broken package.
		if (error instanceof Object && "message" in error) {
			const code = "code" in error ? (error.code ?? undefined) : undefined;

			// oxlint-disable-next-line anti-slop/no-runtime-typeof -- native load failures: the optional validator cannot validate its own absence
			if (typeof error.message === "string" && (code === undefined || typeof code === "string")) {
				if (isMissingOptionalDependency({ message: error.message, code }, "typebox")) return null;
			}
		}

		throw error;
	}

	return { Type: typeboxRoot, Value: require("typebox/value") };
}

let hostTypebox: OptionalTypebox | undefined;

let loadedTypebox: OptionalTypebox | null | undefined;

/**
 * Record the `typebox` copy that Pi's extension loader supplies to static
 * imports. The main extension factory calls this before any optional consumer
 * runs, so those consumers reuse Pi's copy instead of loading a second copy
 * from disk, which takes about 270 ms.
 */
export function provideHostTypebox(typebox: OptionalTypebox): void {
	hostTypebox = typebox;
}

/** The host copy when provided, else the optional load, resolved once on first use. */
function optionalTypebox(): OptionalTypebox | null {
	if (hostTypebox) return hostTypebox;

	if (loadedTypebox === undefined) loadedTypebox = loadOptionalTypebox();

	return loadedTypebox;
}

/** Schemas built on first use, together with the `typebox` copy that checks them. */
export interface OptionalTypeboxSchemas<T> {
	Type: OptionalTypebox["Type"];
	Value: OptionalTypebox["Value"];
	schemas: T;
}

/**
 * Build schemas on first use instead of at module evaluation, so the extension
 * factory can provide Pi's `typebox` first. Returns null when `typebox` is
 * missing; callers then use their plain-JSON fallback.
 */
export function lazyTypeboxSchemas<T>(
	build: (Type: OptionalTypebox["Type"]) => T,
): () => OptionalTypeboxSchemas<T> | null {
	let built: OptionalTypeboxSchemas<T> | undefined;

	return () => {
		if (built) return built;

		const typebox = optionalTypebox();

		if (!typebox) return null;
		built = { Type: typebox.Type, Value: typebox.Value, schemas: build(typebox.Type) };

		return built;
	};
}
