// WARNING: every roster change is followed by a widget update, which calls rosterChanged(); keep it so for new paths.
const listeners = new Set<() => void>();

export function onRosterChange(listener: () => void) {
	listeners.add(listener);

	return () => {
		listeners.delete(listener);
	};
}

export function rosterChanged() {
	for (const listener of listeners) listener();
}
