import type { ESTree } from "@oxlint/plugins";

/** The expression under parentheses and TypeScript casts (`as`, `satisfies`, `!`, `<T>x`), which change no runtime value. */
export function unwrap(node: ESTree.Node): ESTree.Node {
	let current = node;

	while (
		current.type === "ParenthesizedExpression" ||
		current.type === "TSAsExpression" ||
		current.type === "TSSatisfiesExpression" ||
		current.type === "TSNonNullExpression" ||
		current.type === "TSTypeAssertion"
	) {
		current = current.expression;
	}

	return current;
}

/** The property a member expression names: `object.name` or `object["name"]`; null for a computed non-string key. */
export function memberName(node: ESTree.MemberExpression): string | null {
	if (!node.computed) return node.property.type === "Identifier" ? node.property.name : null;

	return stringLiteral(node.property);
}

/** The value of a quoted string literal; null for anything else. A string literal is the only Literal whose source starts with a quote. */
function stringLiteral(node: ESTree.Node): string | null {
	return node.type === "Literal" && /^["']/.test(node.raw ?? "") ? String(node.value) : null;
}

/** `object.property` with `object` an identifier of that name, under casts. */
export function isMemberOf(node: ESTree.Node, object: string, property: string): boolean {
	const member = unwrap(node);

	if (member.type !== "MemberExpression" || memberName(member) !== property) return false;

	const target = unwrap(member.object);

	return target.type === "Identifier" && target.name === object;
}

/** The property key of an object literal entry, for a plain or quoted key; null for computed keys and spreads. */
export function propertyKey(property: ESTree.ObjectPropertyKind): string | null {
	if (property.type !== "Property" || property.computed) return null;

	if (property.key.type === "Identifier") return property.key.name;

	return stringLiteral(property.key);
}
