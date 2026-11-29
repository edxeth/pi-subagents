export type StepRange =
	| { kind: "last"; count: number }
	| { kind: "range"; from: number; fromMember?: string; to: number | undefined };

export function parseSteps(text: string) {
	const range = /^\s*(\d{1,9}(?:\.\d{1,9})*)?\s*-\s*(\d{1,9})?\s*$/.exec(text);
	const single = /^\s*(\d{1,9})\s*$/.exec(text);

	if (single) return { kind: "range", from: Number(single[1]), to: Number(single[1]) } satisfies StepRange;

	if (!range || (range[1] === undefined && range[2] === undefined)) return undefined;

	if (range[1] === undefined) return { kind: "last", count: Number(range[2]) } satisfies StepRange;
	const from = Number(range[1].split(".")[0]);
	const to = range[2] === undefined ? undefined : Number(range[2]);

	return range[1].includes(".")
		? ({ kind: "range", from, fromMember: range[1], to } satisfies StepRange)
		: ({ kind: "range", from, to } satisfies StepRange);
}
