import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { assert, createTestDir, describe, it, join, writeFileSync } from "../support/index.ts";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

const OXLINT_BIN = join(REPO_ROOT, "node_modules", ".bin", "oxlint");

const DICTIONARY_TYPE_RULES = ["anti-slop(no-unsafe-dictionary-type)", "anti-slop(no-known-value-widening)"];

function lintCodes(source: string, extension: "ts" | "mjs" = "ts") {
	const file = join(createTestDir(), `sample.${extension}`);
	writeFileSync(file, source);

	const run = spawnSync(OXLINT_BIN, ["-c", join(REPO_ROOT, ".oxlintrc.json"), "--format", "json", file], {
		encoding: "utf8",
	});

	const report: { diagnostics: { code: string }[] } = JSON.parse(run.stdout);

	return report.diagnostics.map((diagnostic) => diagnostic.code);
}

void describe("vendored anti-slop dictionary-type rules (installed Oxlint, repository config)", () => {
	void it("rejects an any-valued dictionary and a widened known object", () => {
		const codes = lintCodes(
			[
				"export const dictionary: Record<string, any> = {};",
				"",
				"export function widen() {",
				"\tconst known: object = { a: 1 };",
				"",
				"\treturn known;",
				"}",
				"",
			].join("\n"),
		);

		for (const rule of DICTIONARY_TYPE_RULES)
			assert.ok(codes.includes(rule), `expected ${rule} in ${codes.join(", ")}`);
	});

	void it("accepts a concretely typed dictionary and a satisfies-validated object", () => {
		const codes = lintCodes(
			[
				"export const counts: Record<string, number> = {};",
				"",
				"export const config = { a: 1 } satisfies object;",
				"",
			].join("\n"),
		);

		for (const rule of DICTIONARY_TYPE_RULES) assert.ok(!codes.includes(rule), `unexpected ${rule}`);
	});
});

void it("rejects undeclared JavaScript helpers while accepting Node globals", () => {
	assert.ok(lintCodes("missingSmokeHelper();\n", "mjs").includes("eslint(no-undef)"));
	assert.ok(!lintCodes("console.log(process.platform);\n", "mjs").includes("eslint(no-undef)"));
});

void describe("vendored anti-slop require-readable-spacing (installed Oxlint, repository config)", () => {
	const SPACING_RULE = "anti-slop(require-readable-spacing)";

	void it("accepts a module-scope group of single-line bindings without blank lines", () => {
		const codes = lintCodes(
			[
				"export const first = 1;",
				"export const second = 2;",
				"const third = first + second;",
				"",
				"export { third };",
				"",
			].join("\n"),
		);

		assert.ok(!codes.includes(SPACING_RULE), `unexpected ${SPACING_RULE}`);
	});

	void it("rejects a documented single-line binding glued to the previous binding", () => {
		const codes = lintCodes(
			["export const first = 1;", "// The second value.", "export const second = 2;", ""].join("\n"),
		);

		assert.ok(codes.includes(SPACING_RULE), `expected ${SPACING_RULE} in ${codes.join(", ")}`);
	});
});
