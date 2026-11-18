import { type Context, type Definition, defineRule, type ESTree, type Scope } from "@oxlint/plugins";
import { isMemberOf, memberName, unwrap } from "./syntax.ts";
import { isTestCode } from "./test-code.ts";

/** node:test mock calls that can put a replacement in place of a real member or module. */
const MOCK_REPLACERS = new Set(["method", "getter", "setter", "property", "module"]);

/** Calls whose first argument gets members defined, assigned or deleted. */
const MUTATORS: [string, string][] = [
	["Object", "defineProperty"],
	["Object", "defineProperties"],
	["Object", "assign"],
	["Reflect", "set"],
	["Reflect", "defineProperty"],
	["Reflect", "deleteProperty"],
];

/** Members of `process` that hold the process's input and exit status, not an implementation. */
const PROCESS_STATE = ["env", "argv", "exitCode"];

function isProcessState(node: ESTree.Node): boolean {
	return PROCESS_STATE.some((name) => isMemberOf(node, "process", name));
}

const INSTEAD =
	"Give the code under test a dependency parameter and pass a fake through it (`mock.fn()` for a function). To watch calls, use `mock.method(object, name)` without an implementation; to move the clock, use `mock.timers`.";

/** The declaration an identifier resolves to in this file; undefined for a global, whatever globals the config declares. */
function declarationOf(context: Context, identifier: ESTree.Node & { name: string }): Definition | undefined {
	for (let scope: Scope | null = context.sourceCode.getScope(identifier); scope !== null; scope = scope.upper) {
		const definition = scope.set.get(identifier.name)?.defs[0];

		if (definition !== undefined) return definition;
	}

	return undefined;
}

/** A global, or a namespace or default import binding of a module. */
function isSharedBinding(context: Context, identifier: ESTree.Node & { name: string }): boolean {
	const definition = declarationOf(context, identifier);

	if (definition === undefined) return true;

	return (
		definition.type === "ImportBinding" &&
		(definition.node.type === "ImportNamespaceSpecifier" || definition.node.type === "ImportDefaultSpecifier")
	);
}

/**
 * Whether changing a member of this expression changes code that other modules share: a global object (any global
 * reference such as `process`, `globalThis`, `console`, `Date`), a namespace or default import binding of a module,
 * any `X.prototype`, or an object reached from one of these. `process.env`, `process.argv` and `process.exitCode`
 * are the process's input and exit status, not implementations, so they and their subtrees are exempt.
 */
function isSharedTarget(context: Context, node: ESTree.Node): boolean {
	const target = unwrap(node);

	if (target.type === "Identifier") return isSharedBinding(context, target);

	if (target.type !== "MemberExpression") return false;

	if (memberName(target) === "prototype") return true;

	if (isProcessState(target)) return false;

	return isSharedTarget(context, target.object);
}

function isMockReceiver(node: ESTree.Node): boolean {
	const receiver = unwrap(node);

	if (receiver.type === "Identifier") return receiver.name === "mock";

	return receiver.type === "MemberExpression" && memberName(receiver) === "mock";
}

/** `mock.method(o, n, impl)` and its getter/setter forms replace; a third argument that is an object literal is the options. */
function mockReplaces(method: string, args: ESTree.Argument[]): boolean {
	if (method === "module") return true;

	const replacement = args[2];

	if (replacement === undefined) return false;

	return method === "property" || unwrap(replacement).type !== "ObjectExpression";
}

/**
 * Tests may not replace globals, modules, prototypes or process methods. Fakes go in through the code's own
 * dependency parameters; `mock.fn()`, observing spies and `mock.timers` stay allowed. A method patched on a local
 * object instance (`Object.defineProperty(session, ...)`) is out of reach: the rule cannot tell a fake from shared code.
 */
export const noReplacedDependenciesRule = defineRule({
	meta: {
		type: "problem",
		docs: { description: "Disallow tests that replace globals, modules, prototypes or process methods." },
		messages: {
			mockReplacement: `\`{{call}}\` with a replacement swaps a real implementation that other code shares. ${INSTEAD}`,
			mockModule: `\`mock.module\` replaces a module for every importer. ${INSTEAD}`,
			sharedMutation: `This replaces a member of \`{{target}}\`, which other code shares. ${INSTEAD}`,
		},
	},
	create(context) {
		if (!isTestCode(context)) return {};

		function checkMember(node: ESTree.Node, target: ESTree.Node): void {
			const member = unwrap(target);

			if (member.type !== "MemberExpression" || isProcessState(member) || !isSharedTarget(context, member.object))
				return;

			context.report({
				node,
				messageId: "sharedMutation",
				data: { target: context.sourceCode.getText(unwrap(member.object)) },
			});
		}

		return {
			AssignmentExpression(node) {
				checkMember(node, node.left);
			},
			UnaryExpression(node) {
				if (node.operator === "delete") checkMember(node, node.argument);
			},
			CallExpression(node) {
				const callee = unwrap(node.callee);

				if (callee.type !== "MemberExpression") return;

				const method = memberName(callee);

				if (method !== null && MOCK_REPLACERS.has(method) && isMockReceiver(callee.object)) {
					if (!mockReplaces(method, node.arguments)) return;

					if (method === "module") context.report({ node, messageId: "mockModule" });
					else context.report({ node, messageId: "mockReplacement", data: { call: `mock.${method}` } });

					return;
				}

				const target = node.arguments[0];

				if (target === undefined || !MUTATORS.some(([object, name]) => isMemberOf(callee, object, name))) return;

				if (!isSharedTarget(context, target)) return;

				context.report({
					node,
					messageId: "sharedMutation",
					data: { target: context.sourceCode.getText(unwrap(target)) },
				});
			},
		};
	},
});
