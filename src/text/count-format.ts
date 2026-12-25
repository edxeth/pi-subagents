export function formatCompactCount(count: number) {
	if (count >= 1_000_000) {
		return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
	}

	if (count >= 1_000) {
		return `${(count / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
	}

	return `${count}`;
}

export function formatWholeCompactCount(count: number) {
	if (count >= 1_000_000) return formatCompactCount(count);

	return count >= 1_000 ? `${Math.round(count / 1_000)}K` : `${Math.round(count)}`;
}
