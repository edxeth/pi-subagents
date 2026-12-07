import { inlinePlain } from "../tools/jobs/jobs-plain-text.ts";

// WARNING: a command is another agent's text and goes into a model's text and the operator's TUI: it passes the operator-safe inline boundary first, then is cut by code point, so no cut splits a character and no control character survives (review F4).
export function commandPreview(command: string, limit: number) {
	const characters = Array.from(inlinePlain(command.replace(/\s+/g, " ").trim()));

	return characters.length > limit ? `${characters.slice(0, limit - 1).join("")}…` : characters.join("");
}
