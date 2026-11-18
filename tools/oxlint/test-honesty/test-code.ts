import { relative, sep } from "node:path";
import type { Context, ESTree } from "@oxlint/plugins";

/**
 * Whether the linted file is test code: a `*.test.*` file, anything under `test/` or under a `test/` directory inside
 * `src/`, or a `scripts/**\/*.mjs` file that imports `node:test`. Paths are relative to the directory oxlint runs in.
 */
export function isTestCode(context: Context): boolean {
	const path = relative(context.cwd, context.filename).split(sep).join("/");

	if (/\.test\.[cm]?[jt]sx?$/.test(path) || path.startsWith("test/")) return true;

	if (path.startsWith("src/")) return path.split("/").slice(1, -1).includes("test");

	if (path.startsWith("scripts/") && path.endsWith(".mjs")) return importsNodeTest(context.sourceCode.ast);

	return false;
}

function importsNodeTest(program: ESTree.Program): boolean {
	return program.body.some(
		(statement) => statement.type === "ImportDeclaration" && statement.source.value === "node:test",
	);
}
