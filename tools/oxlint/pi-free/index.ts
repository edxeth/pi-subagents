import { defineRule, type ESTree, eslintCompatPlugin } from "@oxlint/plugins";

/**
 * Rules for the pi-free zone (`boundaries` in `.fallowrc.json`): the files the detached verifier supervisors load
 * outside Pi. Fallow confines the zone's value imports to the zone and oxlint's `no-restricted-imports` bans Pi
 * specifiers; these rules close the loads neither of them sees. `.oxlintrc.json` enables them for the zone files only.
 *
 * This is a static regression guard over the module syntax the repository uses, not a sandbox: code built at
 * runtime (`new Function`, `eval`), a loader passed around under another name, and loads in a spawned process are
 * out of its reach.
 */

const PI_PACKAGE_SCOPE = "@earendil-works/";

const NODE_MODULE_SPECIFIERS = new Set(["node:module", "module"]);

/** The string a quoted-literal argument names, or null for anything else (templates included: Fallow and no-restricted-imports read quoted strings only). */
function quotedSpecifier(argument: ESTree.Argument | undefined): string | null {
	if (argument === undefined || argument.type !== "Literal") return null;

	// A string literal is the only Literal whose source text starts with a quote.
	return /^["']/.test(argument.raw ?? "") ? String(argument.value) : null;
}

/** The name a call goes through: `name()`, `object.name()`, or `object["name"]()`. */
function calleeName(callee: ESTree.Expression): string | null {
	if (callee.type === "Identifier") return callee.name;

	if (callee.type !== "MemberExpression") return null;

	if (callee.computed) return quotedSpecifier(callee.property);

	return callee.property.type === "Identifier" ? callee.property.name : null;
}

function isImportMetaUrl(node: ESTree.Argument | undefined): boolean {
	return (
		node !== undefined &&
		node.type === "MemberExpression" &&
		!node.computed &&
		node.object.type === "MetaProperty" &&
		node.object.meta.name === "import" &&
		node.object.property.name === "meta" &&
		node.property.type === "Identifier" &&
		node.property.name === "url"
	);
}

/** `export { type A } from "x"` keeps `export {} from "x"` at runtime, which loads x; `export type { A } from "x"` is erased. */
const noExportTypeSideEffectsRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Disallow a re-export whose specifiers are all inline type qualifiers; a top-level export type is erased, the inline form still loads the module.",
		},
		messages: {
			exportTypeSideEffects:
				"Only the inline type qualifiers are removed, which leaves `export {} from` and loads the module at runtime. Use `export type { ... } from`.",
		},
	},
	createOnce(context) {
		return {
			ExportNamedDeclaration(node) {
				if (node.source === null || node.exportKind === "type" || node.specifiers.length === 0) return;

				if (node.specifiers.some((specifier) => specifier.exportKind !== "type")) return;

				context.report({ node, messageId: "exportTypeSideEffects" });
			},
		};
	},
});

/**
 * Loads that the import graph cannot see. Allowed: `require("x")` and `import("x")` with a quoted string, and one
 * loader form, `const require = createRequire(import.meta.url)` at module level with `createRequire` imported by
 * that name from node:module. Rejected: any other argument (a template literal included, since Fallow and
 * no-restricted-imports do not read it), a `require()` of a Pi package, every other way to reach `createRequire`
 * (another base, another name, node:module through `require()` or `import()`), and `process.getBuiltinModule`.
 */
const noUnseenLoadRule = defineRule({
	meta: {
		type: "problem",
		docs: { description: "Disallow module loads in the pi-free zone that the import graph cannot see." },
		messages: {
			dynamicArgument:
				"A `{{call}}` without a quoted string argument could load a Pi package unseen. Pass a quoted string literal.",
			piRequire: "`{{specifier}}` is a Pi package; the pi-free zone loads outside Pi.",
			createRequire:
				'`createRequire` is allowed only as `const require = createRequire(import.meta.url)` at module level, so every load stays a visible `require("...")` call resolved from this file.',
			moduleImport:
				'Reach node:module only through `import { createRequire } from "node:module"`; other module APIs, aliases, `require()`, and `import()` hide loads from the rules.',
			builtinModule: "`process.getBuiltinModule` bypasses the import rules of the pi-free zone.",
		},
	},
	createOnce(context) {
		function checkLoad(
			node: ESTree.ImportExpression | ESTree.CallExpression,
			call: string,
			specifier: string | null,
		): void {
			if (specifier === null) {
				context.report({ node, messageId: "dynamicArgument", data: { call } });
			} else if (NODE_MODULE_SPECIFIERS.has(specifier)) {
				context.report({ node, messageId: "moduleImport" });
			} else if (call === "require()" && specifier.startsWith(PI_PACKAGE_SCOPE)) {
				context.report({ node, messageId: "piRequire", data: { specifier } });
			}
		}

		return {
			ImportDeclaration(node) {
				if (node.importKind === "type" || !NODE_MODULE_SPECIFIERS.has(node.source.value)) return;

				const sanctioned = node.specifiers.every(
					(specifier) =>
						specifier.type === "ImportSpecifier" &&
						specifier.imported.type === "Identifier" &&
						specifier.imported.name === "createRequire" &&
						specifier.local.name === "createRequire",
				);

				if (!sanctioned) context.report({ node, messageId: "moduleImport" });
			},
			ImportExpression(node) {
				checkLoad(node, "import()", quotedSpecifier(node.source));
			},
			CallExpression(node) {
				const name = calleeName(node.callee);

				if (name === "getBuiltinModule") {
					context.report({ node, messageId: "builtinModule" });

					return;
				}

				if (name === "createRequire") {
					const declarator = node.parent;

					const sanctioned =
						declarator.type === "VariableDeclarator" &&
						declarator.id.type === "Identifier" &&
						declarator.id.name === "require" &&
						declarator.parent.type === "VariableDeclaration" &&
						declarator.parent.kind === "const" &&
						declarator.parent.parent.type === "Program" &&
						node.arguments.length === 1 &&
						isImportMetaUrl(node.arguments[0]);

					if (!sanctioned) context.report({ node, messageId: "createRequire" });

					return;
				}

				if (node.callee.type !== "Identifier" || node.callee.name !== "require") return;

				checkLoad(node, "require()", quotedSpecifier(node.arguments[0]));
			},
		};
	},
});

export default eslintCompatPlugin({
	meta: { name: "pi-free" },
	rules: {
		"no-export-type-side-effects": noExportTypeSideEffectsRule,
		"no-unseen-load": noUnseenLoadRule,
	},
});
