interface KindDirection {
	to: "parent" | "child";
	from: "parent" | "child";
	rule: string;
	instead: string;
}

const REQUEST_INSTEAD = 'Use kind "request" instead.';

// WARNING: the kinds that travel one way only, as each side names the other: the sender checks `to` before it writes, the receiver checks `from` again, because the letter comes from another process.
export const KIND_DIRECTIONS: ReadonlyMap<string, KindDirection> = new Map([
	[
		"question",
		{
			to: "parent",
			from: "child",
			rule: "a question goes only from a child to its own parent",
			instead: 'Use kind "request" to ask for an answer.',
		},
	],
	[
		"interrupt",
		{
			to: "child",
			from: "parent",
			rule: "an interrupt goes only from a parent to its own child",
			instead: REQUEST_INSTEAD,
		},
	],
	[
		"background",
		{
			to: "child",
			from: "parent",
			rule: "a background move goes only from a parent to its own child",
			instead: REQUEST_INSTEAD,
		},
	],
]);
