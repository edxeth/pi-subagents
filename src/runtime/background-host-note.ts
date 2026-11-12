/**
 * The parent-facing warning for a background child that a herdr-core terminal should host but that runs as a plain
 * process (README "herdr-core children"), or undefined for any other child.
 */
export function backgroundHostFallbackWarning(subject: {
	name: string;
	backgroundHostFallback?: string;
}): string | undefined {
	if (!subject.backgroundHostFallback) return undefined;

	return `Warning: background sub-agent "${subject.name}" runs as a plain process, not in a herdr-core terminal: ${subject.backgroundHostFallback}. The Herdr apps do not list it under its parent.`;
}

/** The same warning as a paragraph after a result text; empty for any other child. */
export function formatBackgroundHostFallbackNote(subject: { name: string; backgroundHostFallback?: string }): string {
	const warning = backgroundHostFallbackWarning(subject);

	return warning ? `\n\n${warning}` : "";
}
