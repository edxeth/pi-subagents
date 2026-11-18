#!/usr/bin/env node
import { listJsonlFiles, parseJsonl } from "./live-test-common.mjs";
import { readJsonString } from "../src/session/session-json.ts";

function rosterContentFromFile(file) {
	for (const event of parseJsonl(file)) {
		const message = event?.message ?? event;

		const content = readJsonString(message?.content);

		if (message?.customType === "subagent_roster" && content !== undefined) return content;
	}

	return null;
}

export function findRosterContent(sessionDir) {
	for (const file of listJsonlFiles(sessionDir)) {
		const content = rosterContentFromFile(file);

		if (content !== null) return content;
	}

	return null;
}
