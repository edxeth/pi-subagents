import { defineRule, type ESTree } from "@oxlint/plugins";
import { memberName, propertyKey, unwrap } from "./syntax.ts";
import { isTestCode } from "./test-code.ts";

const TEST_FUNCTIONS = new Set(["it", "test", "describe", "suite"]);

const HOOKS = new Set(["before", "after", "beforeEach", "afterEach"]);

const MODIFIERS = new Set(["only", "skip", "todo"]);

/**
 * A node:test registration: `it`/`test`/`describe`/`suite` and the hooks by name, their `.only`/`.skip`/`.todo`
 * forms, and `<context>.test` or `<context>.<hook>` on any receiver (a subtest or hook of a test context).
 */
function isRegistration(node: ESTree.Node): boolean {
	const callee = unwrap(node);

	if (callee.type === "Identifier") return TEST_FUNCTIONS.has(callee.name) || HOOKS.has(callee.name);

	if (callee.type !== "MemberExpression") return false;

	const name = memberName(callee);

	if (name === null) return false;

	if (name === "test" || HOOKS.has(name)) return true;

	const object = unwrap(callee.object);

	return MODIFIERS.has(name) && object.type === "Identifier" && TEST_FUNCTIONS.has(object.name);
}

/** One global `--test-timeout` on the command line is the only time limit; tests, suites, hooks and subtests set none. */
export const noTestTimeLimitsRule = defineRule({
	meta: {
		type: "problem",
		docs: { description: "Disallow per-test, per-suite, per-hook and subtest time limits." },
		messages: {
			timeout:
				"Remove this time limit: the one global `--test-timeout` on the `node --test` command line is the only limit. If the work needs longer, wait on the event it depends on instead of raising its budget.",
		},
	},
	create(context) {
		if (!isTestCode(context)) return {};

		return {
			CallExpression(node) {
				if (!isRegistration(node.callee)) return;

				for (const argument of node.arguments) {
					const options = unwrap(argument);

					if (options.type !== "ObjectExpression") continue;

					for (const property of options.properties) {
						if (propertyKey(property) === "timeout") context.report({ node: property, messageId: "timeout" });
					}
				}
			},
		};
	},
});
