interface DetailField {
	label: string;
	value: string;
}

export interface DetailSection {
	title: string;
	fields: DetailField[];
}

export interface DetailRow<Subject> {
	label: string;
	value: (subject: Subject) => string | undefined;
}

export function buildDetailSection<Subject>(title: string, rows: ReadonlyArray<DetailRow<Subject>>, subject: Subject) {
	const fields: DetailField[] = [];

	for (const { label, value } of rows) {
		const text = value(subject);

		if (text !== undefined) fields.push({ label, value: text });
	}

	return { title, fields } satisfies DetailSection;
}
