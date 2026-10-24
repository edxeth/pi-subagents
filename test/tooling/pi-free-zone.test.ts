import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { assert, createTestDir, describe, it, join, mkdirSync, readFileSync, writeFileSync } from "../support/index.ts";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

const FALLOW_BIN = join(REPO_ROOT, "node_modules", ".bin", "fallow");

const OXLINT_BIN = join(REPO_ROOT, "node_modules", ".bin", "oxlint");

const DETACHED_ENTRIES = ["src/vf/supervisor/main.ts", "src/vf/supervisor/verified-main.ts"];

const ZONE_LINT_RULES = [
	"eslint/no-restricted-imports",
	"typescript/no-import-type-side-effects",
	"pi-free/no-export-type-side-effects",
	"pi-free/no-unseen-load",
];

type FallowConfig = {
	boundaries: { zones: { name: string; patterns: string[] }[]; rules: { from: string }[] };
	rules: Record<string, string>;
};

type RestrictedImportPattern = { group: string[]; allowTypeImports: boolean; message: string };

type OxlintConfig = {
	jsPlugins: { name: string; specifier: string }[];
	overrides: { files: string[]; rules: Record<string, string | [string, { patterns: RestrictedImportPattern[] }]> }[];
};

type FallowReport = { boundary_violations: { from_path: string; to_path: string }[] };

type OxlintReport = { diagnostics: { code: string; filename: string }[] };

/** The repo configs are JSONC with full-line comments only; strip those before parsing. */
function readJsonc(path: string): string {
	return readFileSync(path, "utf8").replace(/^\s*\/\/.*$/gm, "");
}

const fallowConfig: FallowConfig = JSON.parse(readJsonc(join(REPO_ROOT, ".fallowrc.json")));

const oxlintConfig: OxlintConfig = JSON.parse(readJsonc(join(REPO_ROOT, ".oxlintrc.json")));

function piFreeZonePatterns(): string[] {
	const zone = fallowConfig.boundaries.zones.find((candidate) => candidate.name === "pi-free");

	assert.ok(zone, ".fallowrc.json declares no pi-free zone");

	return zone.patterns;
}

function writeFiles(root: string, files: Record<string, string>): void {
	for (const [relativePath, content] of Object.entries(files)) {
		const file = join(root, relativePath);

		mkdirSync(join(file, ".."), { recursive: true });
		writeFileSync(file, content);
	}
}

/** A disposable project that carries the real zone and severities, with every fixture file reachable from the entry. */
function boundaryViolations(files: Record<string, string>): string[] {
	const root = createTestDir();

	const config = {
		entry: ["src/index.ts"],
		boundaries: fallowConfig.boundaries,
		rules: { "boundary-violation": "error" },
	};

	writeFiles(root, {
		"package.json": '{ "name": "pi-free-zone-fixture", "type": "module" }\n',
		".fallowrc.json": JSON.stringify(config),
		"src/index.ts": Object.keys(files)
			.filter((relativePath) => relativePath.startsWith("src/"))
			.map((relativePath) => `export * from "./${relativePath.slice("src/".length)}";`)
			.join("\n"),
		...files,
	});

	// Fallow exits non-zero when it reports issues, so read the JSON instead of the status.
	const run = spawnSync(
		FALLOW_BIN,
		["dead-code", "--root", root, "-c", join(root, ".fallowrc.json"), "--format", "json"],
		{
			encoding: "utf8",
		},
	);

	const report: FallowReport = JSON.parse(run.stdout);

	return report.boundary_violations.map((violation) => `${violation.from_path} -> ${violation.to_path}`).toSorted();
}

/** Lint fixture files with the real overrides and the real pi-free plugin; nothing else is enabled. */
function zoneLintCodes(files: Record<string, string>) {
	const root = createTestDir();

	const config = {
		jsPlugins: oxlintConfig.jsPlugins
			.filter((plugin) => plugin.name === "pi-free")
			.map((plugin) => ({ name: plugin.name, specifier: join(REPO_ROOT, plugin.specifier) })),
		overrides: oxlintConfig.overrides,
	};

	writeFiles(root, { ".oxlintrc.json": JSON.stringify(config), ...files });

	const run = spawnSync(OXLINT_BIN, ["-c", join(root, ".oxlintrc.json"), "--format", "json", "."], {
		cwd: root,
		encoding: "utf8",
	});

	const report: OxlintReport = JSON.parse(run.stdout);

	const codes = new Map<string, string[]>(Object.keys(files).map((relativePath) => [relativePath, []]));

	for (const diagnostic of report.diagnostics) {
		codes.get(diagnostic.filename.replaceAll("\\", "/"))?.push(diagnostic.code);
	}

	return Object.fromEntries(codes);
}

const LOADER = 'import { createRequire } from "node:module";\n\nconst require = createRequire(import.meta.url);\n';

void describe("pi-free zone (detached verifier supervisors load no Pi package)", () => {
	void it("lists the same files in the Fallow zone and the oxlint override, starting from the detached entries", () => {
		const zone = piFreeZonePatterns();

		const override = oxlintConfig.overrides.find((candidate) => "pi-free/no-unseen-load" in candidate.rules);

		assert.ok(override, ".oxlintrc.json has no override enabling pi-free/no-unseen-load");
		assert.deepEqual(override.files, zone);

		for (const rule of ZONE_LINT_RULES) assert.ok(rule in override.rules, `override lacks ${rule}`);

		for (const entry of ["src/worktree/**", ...DETACHED_ENTRIES])
			assert.ok(zone.includes(entry), `zone lacks ${entry}`);

		assert.ok(oxlintConfig.jsPlugins.some((plugin) => plugin.name === "pi-free"));
		assert.equal(fallowConfig.rules["boundary-violation"], "error");
	});

	void it("reports value imports from the zone into any other file, src or not, and lets type-only imports through", () => {
		const violations = boundaryViolations({
			"src/worktree/value.ts": 'import { widget } from "../runtime/widget.ts";\n\nexport const value = widget;\n',
			"src/worktree/lazy.ts": 'export async function lazy() {\n\treturn import("../runtime/widget.ts");\n}\n',
			"src/worktree/types.ts":
				'import type { Widget } from "../runtime/widget.ts";\n\nexport const types: Widget | null = null;\n',
			"src/worktree/helper.ts":
				'import { helper } from "../../scripts/helper.ts";\n\nexport const viaScripts = helper;\n',
			"src/worktree/decoys.ts":
				'// import { x } from "../runtime/widget.ts";\n/* import { y } from "../../scripts/helper.ts"; */\nexport const decoys = \'import("../runtime/widget.ts")\';\n',
			"src/runtime/widget.ts": "export type Widget = { n: number };\n\nexport const widget: Widget = { n: 1 };\n",
			"scripts/helper.ts": "export const helper = 1;\n",
		});

		assert.deepEqual(violations, [
			"src/worktree/helper.ts -> scripts/helper.ts",
			"src/worktree/lazy.ts -> src/runtime/widget.ts",
			"src/worktree/value.ts -> src/runtime/widget.ts",
		]);
	});

	void it("rejects static, re-exported, and dynamic Pi imports in zone files, allows import type, and ignores other files", () => {
		const codes = zoneLintCodes({
			"src/worktree/static.ts": 'import { x } from "@earendil-works/pi-ai";\n\nexport const value = x;\n',
			"src/vf/supervisor/verified-main.ts": 'export { y } from "@earendil-works/pi-coding-agent";\n',
			"src/worktree/dynamic.ts": 'export async function load() {\n\treturn import("@earendil-works/pi-tui");\n}\n',
			"src/worktree/types.ts":
				'import type { AgentSession } from "@earendil-works/pi-coding-agent";\n\nexport const session: AgentSession | null = null;\n',
			"src/launch/outside.ts": 'import { x } from "@earendil-works/pi-ai";\n\nexport const outside = x;\n',
		});

		assert.deepEqual(codes, {
			"src/worktree/static.ts": ["eslint(no-restricted-imports)"],
			"src/vf/supervisor/verified-main.ts": ["eslint(no-restricted-imports)"],
			"src/worktree/dynamic.ts": ["eslint(no-restricted-imports)"],
			"src/worktree/types.ts": [],
			"src/launch/outside.ts": [],
		});
	});

	void it("rejects the inline type forms that still load a module at runtime, and keeps the top-level type forms", () => {
		const codes = zoneLintCodes({
			"src/worktree/inline-import.ts": 'import { type A } from "./a.ts";\n\nexport const value: A | null = null;\n',
			"src/worktree/inline-export.ts": 'export { type A } from "./a.ts";\n',
			"src/worktree/top-level.ts":
				'import type { A } from "./a.ts";\n\nexport type { B } from "./a.ts";\n\nexport const value: A | null = null;\n',
			"src/launch/outside.ts":
				'import { type A } from "./a.ts";\n\nexport { type B } from "./a.ts";\n\nexport const value: A | null = null;\n',
		});

		assert.deepEqual(codes, {
			"src/worktree/inline-import.ts": ["typescript(no-import-type-side-effects)"],
			"src/worktree/inline-export.ts": ["pi-free(no-export-type-side-effects)"],
			"src/worktree/top-level.ts": [],
			"src/launch/outside.ts": [],
		});
	});

	void it("allows the quoted typebox loads of the loader form and rejects the loads the import graph cannot follow", () => {
		const codes = zoneLintCodes({
			"src/tools/optional-dependency.ts": `${LOADER}\nexport const typebox = [require("typebox"), require("typebox/value")];\n`,
			"src/worktree/type-module.ts": 'import type { Module } from "node:module";\n\nexport type { Module };\n',
			"src/worktree/pi-require.ts": `${LOADER}\nexport const ai = require("@earendil-works/pi-ai");\n`,
			"src/worktree/computed.ts": `${LOADER}\nexport function load(name: string) {\n\treturn [require(name), import(name)];\n}\n`,
			"src/worktree/template.ts": `${LOADER}\nexport const loads = [require(\`typebox/value\`), import(\`@earendil-works/pi-ai\`)];\n`,
			"src/worktree/rebased.ts":
				'import { createRequire } from "node:module";\n\nconst require = createRequire(process.cwd() + "/src/host/base.ts");\n\nexport const leaf = require("./leaf.ts");\n',
			"src/worktree/module-via-import.ts":
				'export async function make() {\n\tconst { createRequire: load } = await import("node:module");\n\n\treturn load;\n}\n',
			"src/worktree/module-via-require.ts": `${LOADER}\nexport const nodeModule = require("node:module");\n`,
			"src/worktree/computed-builtin.ts": 'export const nodeModule = process["getBuiltinModule"]("node:module");\n',
			"src/worktree/renamed.ts":
				'import { createRequire } from "node:module";\n\nconst load = createRequire(import.meta.url);\n\nexport const ai = load("@earendil-works/pi-ai");\n',
			"src/worktree/immediate.ts":
				'import { createRequire } from "node:module";\n\nexport const ai = createRequire(import.meta.url)("@earendil-works/pi-ai");\n',
			"src/worktree/namespace.ts":
				'import * as nodeModule from "node:module";\n\nexport const ai = nodeModule.createRequire(import.meta.url)("@earendil-works/pi-ai");\n',
			"src/worktree/builtin.ts": 'export const ai = process.getBuiltinModule("node:module");\n',
		});

		assert.deepEqual(codes, {
			"src/tools/optional-dependency.ts": [],
			"src/worktree/type-module.ts": [],
			"src/worktree/pi-require.ts": ["pi-free(no-unseen-load)"],
			"src/worktree/computed.ts": ["pi-free(no-unseen-load)", "pi-free(no-unseen-load)"],
			"src/worktree/template.ts": ["pi-free(no-unseen-load)", "pi-free(no-unseen-load)"],
			"src/worktree/rebased.ts": ["pi-free(no-unseen-load)"],
			"src/worktree/module-via-import.ts": ["pi-free(no-unseen-load)"],
			"src/worktree/module-via-require.ts": ["pi-free(no-unseen-load)"],
			"src/worktree/computed-builtin.ts": ["pi-free(no-unseen-load)"],
			"src/worktree/renamed.ts": ["pi-free(no-unseen-load)"],
			"src/worktree/immediate.ts": ["pi-free(no-unseen-load)"],
			"src/worktree/namespace.ts": ["pi-free(no-unseen-load)", "pi-free(no-unseen-load)"],
			"src/worktree/builtin.ts": ["pi-free(no-unseen-load)"],
		});
	});
});
