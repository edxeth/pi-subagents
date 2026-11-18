import { randomBytes } from "node:crypto";

/** The id of a new verified run: a local timestamp and a random suffix. */
export function newRunId(): string {
	const now = new Date();

	const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(
		2,
		"0",
	)}-${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}${String(
		now.getSeconds(),
	).padStart(2, "0")}`;

	return `vf-${stamp}-${randomBytes(4).toString("hex")}`;
}
