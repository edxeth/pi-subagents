import { type Context, defineRule, type ESTree } from "@oxlint/plugins";
import { isMemberOf, memberName, unwrap } from "./syntax.ts";
import { isTestCode } from "./test-code.ts";

const TIMER_MODULES = new Set(["node:timers/promises", "timers/promises"]);

type FunctionNode = ESTree.Function | ESTree.ArrowFunctionExpression;

type TimerImports = { setTimeout: Set<string>; scheduler: Set<string>; namespace: Set<string> };

function timerImports(program: ESTree.Program) {
	const imports: TimerImports = { setTimeout: new Set(), scheduler: new Set(), namespace: new Set() };

	for (const statement of program.body) {
		if (statement.type !== "ImportDeclaration" || !TIMER_MODULES.has(statement.source.value)) continue;

		for (const specifier of statement.specifiers) {
			if (specifier.type !== "ImportSpecifier") {
				imports.namespace.add(specifier.local.name);
				continue;
			}

			const imported = specifier.imported.type === "Identifier" ? specifier.imported.name : specifier.imported.value;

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

function soleExpression(body: FunctionNode["body"]) {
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

	return ["globalThis", "global", "window"].some((object) => isMemberOf(callee, object, "setTimeout"));
}

function resolvesAfterTimeout(node: ESTree.NewExpression) {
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

function isLoop(node: ESTree.Node) {
	return node.type === "WhileStatement" || node.type === "DoWhileStatement" || node.type === "ForStatement";
}

function enclosing(node: ESTree.Node) {
	for (let current = node.parent; current !== null; current = current.parent) {
		if (isFunction(current)) return { fn: current, inLoop: false };

		if (isLoop(current)) return { fn: null, inLoop: true };
	}

	return { fn: null, inLoop: false };
}

function topLevelFunctions(program: ESTree.Program) {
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

		function isSleep(expression: ESTree.Node | null) {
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

		const functions = topLevelFunctions(program);

		const awaits: ESTree.AwaitExpression[] = [];

		const returns: ESTree.ReturnStatement[] = [];

		const arrows: ESTree.ArrowFunctionExpression[] = [];

		function returnsSleep(fn: FunctionNode) {
			if (fn.body !== null && fn.body.type !== "BlockStatement") return isSleep(fn.body);

			if (isSleep(soleExpression(fn.body))) return true;

			return returns.some((statement) => enclosing(statement).fn === fn && isSleep(statement.argument));
		}

		function isAllowed(node: ESTree.Node) {
			const { fn, inLoop } = enclosing(node);

			return inLoop || (fn !== null && helpers.has(fn));
		}

		function reportExportedHelpers() {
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
		}

		return {
			AwaitExpression(node) {
				awaits.push(node);
			},
			ReturnStatement(node) {
				if (node.argument !== null && node.argument.type !== "AwaitExpression") returns.push(node);
			},
			ArrowFunctionExpression(node) {
				if (node.body.type !== "BlockStatement" && node.body.type !== "AwaitExpression") arrows.push(node);
			},
			"Program:exit"() {
				for (let grew = true; grew;) {
					grew = false;

					for (const [name, fn] of functions) {
						if (helperNames.has(name) || !returnsSleep(fn)) continue;

						helpers.add(fn);
						helperNames.add(name);
						grew = true;
					}
				}

				reportExportedHelpers();

				for (const node of awaits) {
					if (isSleep(node.argument) && !isAllowed(node)) context.report({ node, messageId: "sleep" });
				}

				for (const node of returns) {
					if (isSleep(node.argument) && !isAllowed(node)) context.report({ node, messageId: "sleep" });
				}

				for (const node of arrows) {
					if (!helpers.has(node) && isSleep(node.body) && !isAllowed(node))
						context.report({ node: node.body, messageId: "sleep" });
				}
			},
		};
	},
});
