export function backgroundHostFallbackWarning(subject: { name: string; backgroundHostFallback?: string }) {
	if (!subject.backgroundHostFallback) return undefined;

	return `Warning: background sub-agent "${subject.name}" runs as a plain process, not in a herdr-core terminal: ${subject.backgroundHostFallback}. The Herdr apps do not list it under its parent.`;
}

export function formatBackgroundHostFallbackNote(subject: { name: string; backgroundHostFallback?: string }) {
	const warning = backgroundHostFallbackWarning(subject);

	return warning ? `\n\n${warning}` : "";
}
