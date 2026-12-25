interface Direction {
	to: "parent" | "child";
	from: "parent" | "child";
}

interface KindDirection extends Direction {
	rule: string;
	instead: string;
}

const TO_PARENT: Direction = { to: "parent", from: "child" };

const TO_CHILD: Direction = { to: "child", from: "parent" };

const REQUEST_INSTEAD = 'Use kind "request" instead.';

function oneWay(subject: string, direction: Direction, instead: string) {
	return { ...direction, rule: `${subject} goes ${directionClause(direction)}`, instead } satisfies KindDirection;
}

// WARNING: the model reads this clause in the refusals and in the kind descriptions of subagent_message.
export function directionClause({ from, to }: Direction) {
	return `only from a ${from} to its own ${to}`;
}

// WARNING: the same clause, said to the member that sends.
export function senderClause({ to }: Direction) {
	return `only to your own ${to}`;
}

export const ONE_WAY_KINDS = {
	question: oneWay("a question", TO_PARENT, 'Use kind "request" to ask for an answer.'),
	interrupt: oneWay("an interrupt", TO_CHILD, REQUEST_INSTEAD),
	background: oneWay("a background move", TO_CHILD, REQUEST_INSTEAD),
};

// WARNING: the kinds that travel one way only, as each side names the other: the sender checks `to` before it writes, the receiver checks `from` again, because the letter comes from another process.
export const KIND_DIRECTIONS: ReadonlyMap<string, KindDirection> = new Map(Object.entries(ONE_WAY_KINDS));
