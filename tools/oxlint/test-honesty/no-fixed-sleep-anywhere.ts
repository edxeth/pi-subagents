import { type Context, defineRule, type ESTree } from "@oxlint/plugins";
import { isMemberOf, memberName, unwrap } from "./syntax.ts";
import { isTestCode } from "./test-code.ts";

const TIMER_MODULES = new Set(["node:timers/promises", "timers/promises"]);

type FunctionNode = ESTree.Function | ESTree.ArrowFunctionExpression;

/** Local names that `node:timers/promises` binds in this file. */
type TimerImports = { setTimeout: Set<string>; scheduler: Set<string>; namespace: Set<string> };

function timerImports(program: ESTree.Program): TimerImports {
	const imports: TimerImports = { setTimeout: new Set(), scheduler: new Set(), namespace: new Set() };

	for (const statement of program.body) {
		if (statement.type !== "ImportDeclaration" || !TIMER_MODULES.has(statement.source.value)) continue;

		for (const specifier of statement.specifiers) {
			if (specifier.type !== "ImportSpecifier") {
				imports.namespace.add(specifier.local.name);
				continue;
			}

			const imported = specifier.imported.type === "Identifier" ? specifier.imported.name : null;

			if (imported === "setTimeout") imports.setTimeout.add(specifier.local.name);
			else if (imported === "scheduler") imports.scheduler.add(specifier.local.name);
		}
	}

	return imports;
}

function isFunction(node: ESTree.Node | null | undefined): node is FunctionNode {
	return (
		node?.type === "ArrowFunctionExpression" ||
		node?.type === "FunctionExpression" ||
		node?.type === "FunctionDeclaration"
	);
}

/** The one expression a function body evaluates: `=> x`, `{ return x; }` or `{ x; }`. */
function soleExpression(body: FunctionNode["body"]): ESTree.Node | null {
	if (body === null) return null;

	if (body.type !== "BlockStatement") return body;

	const [statement, ...rest] = body.body;

	if (rest.length > 0) return null;

	if (statement?.type === "ReturnStatement") return statement.argument;

	return statement?.type === "ExpressionStatement" ? statement.expression : null;
}

function isTimerCall(node: ESTree.Node | null): node is ESTree.CallExpression {
	if (node?.type !== "CallExpression") return false;

	const callee = unwrap(node.callee);

	if (callee.type === "Identifier") return callee.name === "setTimeout";

	return isMemberOf(callee, "globalThis", "setTimeout") || isMemberOf(callee, "global", "setTimeout");
}

/** `new Promise((resolve) => setTimeout(resolve, n))`, with `() => resolve()` as the handler or a block body. */
function resolvesAfterTimeout(node: ESTree.NewExpression): boolean {
	const executor = node.arguments[0];

	if (!isFunction(executor)) return false;

	const resolve = executor.params[0];

	const timer = soleExpression(executor.body);

	if (resolve?.type !== "Identifier" || !isTimerCall(timer)) return false;

	const handler = timer.arguments[0];

	if (handler?.type === "Identifier") return handler.name === resolve.name;

	if (!isFunction(handler)) return false;

	const call = soleExpression(handler.body);

	return call?.type === "CallExpression" && call.callee.type === "Identifier" && call.callee.name === resolve.name;
}

/** Top-level functions of the file by name: `function f`, `const f = () =>`, exported or not. */
function topLevelFunctions(program: ESTree.Program): Map<string, FunctionNode> {
	const functions = new Map<string, FunctionNode>();

	for (const item of program.body) {
		const statement = item.type === "ExportNamedDeclaration" ? item.declaration : item;

		if (statement?.type === "FunctionDeclaration" && statement.id !== null) {
			functions.set(statement.id.name, statement);
		} else if (statement?.type === "VariableDeclaration") {
			for (const declarator of statement.declarations) {
				if (declarator.id.type === "Identifier" && isFunction(declarator.init))
					functions.set(declarator.id.name, declarator.init);
			}
		}
	}

	return functions;
}

/**
 * No fixed sleep may set event order anywhere in test code: an awaited timer promise, a `new Promise` that only
 * resolves from `setTimeout`, `scheduler.wait`, `Bun.sleep`, or a call to a top-level function of the same file whose
 * body only performs one of these. A sleep inside a `while`, `do` or `for` loop of its own function is a bounded
 * poll of a condition without an event and stays allowed. A sleep helper that another file imports would be out of
 * reach, so exporting one is reported where it is exported.
 */
export const noFixedSleepAnywhereRule = defineRule({
	meta: {
		type: "problem",
		docs: { description: "Disallow fixed sleeps that set event order in test code, helpers and fixtures included." },
		messages: {
			sleep:
				"A fixed sleep guesses how long real work takes and fails under load. Await the event this step depends on: the operation's promise, a callback, an emitted event or a watched file. Move time with `mock.timers`; for a condition without an event, re-check it in a loop until a deadline.",
			helper:
				"Do not export a sleep helper: its callers' sleeps are invisible to this rule in their files. Await an event there, or call `setTimeout` from `node:timers/promises` inside the polling loop that needs it.",
		},
	},
	create(context: Context) {
		if (!isTestCode(context)) return {};

		const program = context.sourceCode.ast;

		const timers = timerImports(program);

		const helpers = new Set<FunctionNode>();

		const helperNames = new Set<string>();

		function isSleep(expression: ESTree.Node | null): boolean {
			if (expression === null) return false;

			const node = unwrap(expression.type === "AwaitExpression" ? expression.argument : expression);

			if (node.type === "NewExpression") {
				return node.callee.type === "Identifier" && node.callee.name === "Promise" && resolvesAfterTimeout(node);
			}

			if (node.type !== "CallExpression") return false;

			const callee = unwrap(node.callee);

			if (callee.type === "Identifier") return timers.setTimeout.has(callee.name) || helperNames.has(callee.name);

			if (callee.type !== "MemberExpression") return false;

			const object = unwrap(callee.object);

			const method = memberName(callee);

			if (object.type === "Identifier" && timers.namespace.has(object.name)) return method === "setTimeout";

			if (method === "wait") {
				return (
					(object.type === "Identifier" && (object.name === "scheduler" || timers.scheduler.has(object.name))) ||
					(object.type === "MemberExpression" &&
						memberName(object) === "scheduler" &&
						unwrap(object.object).type === "Identifier")
				);
			}

			return isMemberOf(callee, "Bun", "sleep");
		}

		// A helper may wrap another helper, so repeat until no new one appears.
		const functions = topLevelFunctions(program);

		for (let grew = true; grew;) {
			grew = false;

			for (const [name, fn] of functions) {
				if (helperNames.has(name) || !isSleep(soleExpression(fn.body))) continue;

				helpers.add(fn);
				helperNames.add(name);
				grew = true;
			}
		}

		/** Judge a sleep where it is used: a helper's own body is skipped, a sleep in a loop of its function is a poll. */
		function isAllowed(node: ESTree.AwaitExpression): boolean {
			for (let current: ESTree.Node | null = node.parent; current !== null; current = current.parent) {
				if (isFunction(current)) return helpers.has(current);

				if (current.type === "WhileStatement" || current.type === "DoWhileStatement" || current.type === "ForStatement")
					return true;
			}

			return false;
		}

		for (const item of program.body) {
			if (item.type !== "ExportNamedDeclaration" || item.source !== null) continue;

			const declaration = item.declaration;

			if (
				declaration?.type === "FunctionDeclaration" &&
				declaration.id !== null &&
				helperNames.has(declaration.id.name)
			) {
				context.report({ node: declaration, messageId: "helper" });
			} else if (declaration?.type === "VariableDeclaration") {
				for (const declarator of declaration.declarations) {
					if (declarator.id.type === "Identifier" && helperNames.has(declarator.id.name))
						context.report({ node: declarator, messageId: "helper" });
				}
			}

			for (const specifier of item.specifiers) {
				if (specifier.local.type === "Identifier" && helperNames.has(specifier.local.name))
					context.report({ node: specifier, messageId: "helper" });
			}
		}

		return {
			AwaitExpression(node) {
				if (isSleep(node.argument) && !isAllowed(node)) context.report({ node, messageId: "sleep" });
			},
		};
	},
});
