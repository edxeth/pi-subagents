import { createRequire } from "node:module";
import type * as TypeboxModule from "typebox";
import type * as TypeboxValueModule from "typebox/value";

const require = createRequire(import.meta.url);

export interface ModuleResolutionFailure {
	code?: string;
	message?: string;
}

export interface OptionalTypebox {
	Type: typeof TypeboxModule.Type;
	Value: typeof TypeboxValueModule;
}

export function isMissingOptionalDependency(error: ModuleResolutionFailure, id: string) {
	const message = error.message ?? "";

	return (
		(error.code === "MODULE_NOT_FOUND" || error.code == null) &&
		(message.includes("Cannot find module") || message.includes("Cannot find package")) &&
		message.includes(id)
	);
}

export function loadOptionalTypebox() {
	let typeboxRoot: OptionalTypebox["Type"];

	try {
		typeboxRoot = require("typebox").Type;
	} catch (error) {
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

export function provideHostTypebox(typebox: OptionalTypebox) {
	hostTypebox = typebox;
}

function optionalTypebox() {
	if (hostTypebox) return hostTypebox;

	if (loadedTypebox === undefined) loadedTypebox = loadOptionalTypebox();

	return loadedTypebox;
}

interface OptionalTypeboxSchemas<T> {
	Type: OptionalTypebox["Type"];
	Value: OptionalTypebox["Value"];
	schemas: T;
}

export function lazyTypeboxSchemas<T>(build: (Type: OptionalTypebox["Type"]) => T) {
	let built: OptionalTypeboxSchemas<T> | undefined;

	return () => {
		if (built) return built;

		const typebox = optionalTypebox();

		if (!typebox) return null;
		built = { Type: typebox.Type, Value: typebox.Value, schemas: build(typebox.Type) };

		return built;
	};
}
