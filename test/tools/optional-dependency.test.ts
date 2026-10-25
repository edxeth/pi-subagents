import { createRequire } from "node:module";
import { isMissingOptionalDependency, loadOptionalTypebox } from "../../src/tools/optional-dependency.ts";
import { assert, describe, it } from "../support/index.ts";

const require = createRequire(import.meta.url);

/** The error Node really throws when a package cannot be resolved. */
function captureResolutionFailure(id: string): Error {
	try {
		require(id);
	} catch (error) {
		if (error instanceof Error) return error;
	}

	throw new Error(`expected resolving ${id} to fail`);
}

void describe("optional dependency loading", () => {
	void it("recognizes the failure Node throws for a package that is not installed", () => {
		const missing = "pi-subagents-package-that-does-not-exist";
		const failure = captureResolutionFailure(missing);

		assert.equal(isMissingOptionalDependency(failure, missing), true);
		assert.equal(isMissingOptionalDependency(failure, "typebox"), false);
	});

	void it("does not mistake an unrelated load error for a missing package", () => {
		assert.equal(isMissingOptionalDependency(new Error("boom while evaluating typebox"), "typebox"), false);
		assert.equal(
			isMissingOptionalDependency(
				Object.assign(new Error("Cannot find module 'typebox'"), { code: "ERR_OTHER" }),
				"typebox",
			),
			false,
		);
	});

	void it("recognizes Bun resolution objects with or without a module-not-found code", () => {
		for (const code of [undefined, "MODULE_NOT_FOUND"]) {
			const failure = { name: "ResolveMessage", message: "Cannot find package 'typebox'", code };
			assert.equal(isMissingOptionalDependency(failure, "typebox"), true);
		}
	});

	void it("loads the installed typebox with a callable schema builder", () => {
		const typebox = loadOptionalTypebox();

		assert.ok(typebox);
		assert.equal(typebox.Type.Object({}).type, "object");
	});
});
