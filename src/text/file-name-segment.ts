export function fileNameSegment(text: string) {
	return text.replace(/[^A-Za-z0-9._-]/g, "_");
}
