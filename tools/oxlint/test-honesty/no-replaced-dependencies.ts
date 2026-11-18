import { type Context, defineRule, type ESTree, type Scope } from "@oxlint/plugins";
import { isMemberOf, memberName, unwrap } from "./syntax.ts";
import { isTestCode } from "./test-code.ts";

const MOCK_REPLACERS = new Set(["method", "getter", "setter", "property", "module"]);

const MUTATORS: [string, string][] = [
	["Object", "defineProperty"],
	["Object", "defineProperties"],
	["Object", "assign"],
	["Reflect", "set"],
	["Reflect", "defineProperty"],
	["Reflect", "deleteProperty"],
];

const PROCESS_STATE = ["env", "argv", "exitCode"];

function isProcessState(node: ESTree.Node) {
	return PROCESS_STATE.some((name) => isMemberOf(node, "process", name));
}

const INSTEAD =
	"Give the code under test a dependency parameter and pass a fake through it (`mock.fn()` for a function). To watch calls, use `mock.method(object, name)` without an implementation; to move the clock, use `mock.timers`.";

function declarationOf(context: Context, identifier: ESTree.Node & { name: string }) {
	for (let scope: Scope | null = context.sourceCode.getScope(identifier); scope !== null; scope = scope.upper) {
		const definition = scope.set.get(identifier.name)?.defs[0];

		if (definition !== undefined) return definition;
	}

	return undefined;
}

function isSharedBinding(context: Context, identifier: ESTree.Node & { name: string }) {
	const definition = declarationOf(context, identifier);

	if (definition === undefined) return true;

	return (
		definition.type === "ImportBinding" &&
		(definition.node.type === "ImportNamespaceSpecifier" || definition.node.type === "ImportDefaultSpecifier")
	);
}

function isSharedTarget(context: Context, node: ESTree.Node) {
	const target = unwrap(node);

	if (target.type === "Identifier") return isSharedBinding(context, target);

	if (target.type !== "MemberExpression") return false;

	if (memberName(target) === "prototype") return true;

	if (isProcessState(target)) return false;

	return isSharedTarget(context, target.object);
}

function isMockReceiver(node: ESTree.Node) {
	const receiver = unwrap(node);

	if (receiver.type === "Identifier") return receiver.name === "mock";

	return receiver.type === "MemberExpression" && memberName(receiver) === "mock";
}

function mockReplaces(method: string, args: ESTree.Argument[]) {
	if (method === "module") return true;

	const replacement = args[2];

	if (replacement === undefined) return false;

	return method === "property" || unwrap(replacement).type !== "ObjectExpression";
}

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

		function checkMember(node: ESTree.Node, target: ESTree.Node) {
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
