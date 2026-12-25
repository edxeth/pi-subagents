const FRONTMATTER = /^---\n([\s\S]*?)\n---/;

const BARE_FIELD = /^([^\s:#][^:]*):(.*)/;

const QUOTED_FIELD = /^(?:"([^"]*)"|'([^']*)')\s*:(.*)/;

export interface FrontmatterField {
	key: string;
	plainKey: boolean;
	value: string | undefined;
	line: number;
}

function readField(text: string, line: number) {
	const quoted = QUOTED_FIELD.exec(text);
	const match = quoted ?? BARE_FIELD.exec(text);

	if (!match) return [];
	const key = quoted ? (quoted[1] ?? quoted[2]) : match[1].trim();
	const value = match[match.length - 1];

	return [
		{
			key,
			plainKey: !quoted && key === match[1],
			value: value === "" ? undefined : value.trim(),
			line,
		} satisfies FrontmatterField,
	];
}

function readBlock(lines: readonly string[], start: number) {
	const rest = lines.slice(start);
	const end = rest.findIndex((line) => line.trim() !== "" && !/^[ \t]/.test(line));

	return (end === -1 ? rest : rest.slice(0, end))
		.map((line) => line.replace(/^[ \t]{1,2}/, ""))
		.join("\n")
		.trim();
}

// WARNING: fields keeps every spelling of a key (quoted, or with a space before the colon) and every repeat; has, value and block see plain keys only, and the first one that has a value.
export function readFrontmatter(content: string) {
	const match = FRONTMATTER.exec(content);

	if (!match) return undefined;
	const lines = ["---", ...match[1].split(/\r?\n/)];
	const fields = lines.flatMap(readField);
	const plainFields = (key: string) => fields.filter((field) => field.plainKey && field.key === key);
	const fieldWithValue = (key: string) => plainFields(key).find((field) => field.value !== undefined);

	return {
		fields,
		closingLine: lines.length,
		body: content.slice(match[0].length).trim(),
		has: (key: string) => plainFields(key).length > 0,
		value: (key: string) => fieldWithValue(key)?.value,
		block: (key: string) => {
			const field = fieldWithValue(key);

			return field?.value === "|" ? readBlock(lines, field.line + 1) : field?.value;
		},
	};
}

export type Frontmatter = NonNullable<ReturnType<typeof readFrontmatter>>;

export function withFrontmatterField(content: string, key: string, value: string) {
	const frontmatter = readFrontmatter(content);

	if (!frontmatter) return undefined;
	const current = frontmatter.fields.find((field) => field.plainKey && field.key === key);
	const lines = content.split("\n");
	lines.splice(current?.line ?? frontmatter.closingLine, current ? 1 : 0, `${key}: ${value}`);

	return lines.join("\n");
}

export function commaSeparated(value: string | undefined) {
	return (value ?? "")
		.split(",")
		.map((entry) => entry.trim())
		.filter(Boolean);
}
