import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createTestDir } from "./index.ts";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

const FALLOW_BIN = join(REPO_ROOT, "node_modules", ".bin", "fallow");

type FallowConfig = {
	boundaries: { zones: { name: string; patterns: string[] }[]; rules: { from: string }[] };
	rules: Record<string, string>;
};

type FallowReport = { boundary_violations: { from_path: string; to_path: string }[] };

export function readJsonWithFullLineComments(path: string) {
	return readFileSync(path, "utf8").replace(/^\s*\/\/.*$/gm, "");
}

export const fallowConfig: FallowConfig = JSON.parse(readJsonWithFullLineComments(join(REPO_ROOT, ".fallowrc.json")));

export function writeFiles(root: string, files: Record<string, string>) {
	for (const [relativePath, content] of Object.entries(files)) {
		const file = join(root, relativePath);

		mkdirSync(join(file, ".."), { recursive: true });
		writeFileSync(file, content);
	}
}

export function boundaryViolations(files: Record<string, string>) {
	const root = createTestDir();

	const config = {
		entry: ["src/index.ts"],
		boundaries: fallowConfig.boundaries,
		rules: { "boundary-violation": "error" },
	};

	writeFiles(root, {
		"package.json": '{ "name": "fallow-zones-fixture", "type": "module" }\n',
		".fallowrc.json": JSON.stringify(config),
		"src/index.ts": Object.keys(files)
			.filter((relativePath) => relativePath.startsWith("src/"))
			.map((relativePath) => `export * from "./${relativePath.slice("src/".length)}";`)
			.join("\n"),
		...files,
	});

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
