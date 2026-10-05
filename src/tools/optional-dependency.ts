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
		if (error instanceof Error && isMissingOptionalDependency(error, "typebox")) return null;
		throw error;
	}

	return { Type: typeboxRoot, Value: require("typebox/value") };
}
