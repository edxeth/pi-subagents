import type { ESTree } from "@oxlint/plugins";

export function unwrap(node: ESTree.Node) {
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

export function memberName(node: ESTree.MemberExpression) {
	if (!node.computed) return node.property.type === "Identifier" ? node.property.name : null;

	return stringLiteral(node.property);
}

function stringLiteral(node: ESTree.Node) {
	return node.type === "Literal" && /^["']/.test(node.raw ?? "") ? String(node.value) : null;
}

export function isMemberOf(node: ESTree.Node, object: string, property: string) {
	const member = unwrap(node);

	if (member.type !== "MemberExpression" || memberName(member) !== property) return false;

	const target = unwrap(member.object);

	return target.type === "Identifier" && target.name === object;
}

export function propertyKey(property: ESTree.ObjectPropertyKind) {
	if (property.type !== "Property" || property.computed) return null;

	if (property.key.type === "Identifier") return property.key.name;

	return stringLiteral(property.key);
}
