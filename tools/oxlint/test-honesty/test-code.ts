import { relative, sep } from "node:path";
import type { Context, ESTree } from "@oxlint/plugins";

export function isTestCode(context: Context) {
	const path = relative(context.cwd, context.filename).split(sep).join("/");

	if (/\.test\.[cm]?[jt]sx?$/.test(path) || path.startsWith("test/")) return true;

	if (path.startsWith("src/")) return path.split("/").slice(1, -1).includes("test");

	if (/^scripts\/(?:test|live)-[^/]*\.mjs$/.test(path)) return true;

	if (path.startsWith("scripts/") && path.endsWith(".mjs")) return importsNodeTest(context.sourceCode.ast);

	return false;
}

function importsNodeTest(program: ESTree.Program) {
	return program.body.some(
		(statement) => statement.type === "ImportDeclaration" && statement.source.value === "node:test",
	);
}
