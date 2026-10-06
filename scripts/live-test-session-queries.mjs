#!/usr/bin/env node
/**
 * Session-file queries shared by live harness scripts. Pure over the session
 * directory, so the roster contract stays unit-testable without a live run.
 */
import { listJsonlFiles, parseJsonl } from "./live-test-common.mjs";
import { readJsonString } from "../src/session/session-json.ts";

/**
 * First roster payload found in one session file, or null. Tolerant reader:
 * blank and malformed lines are skipped (live-test-common parseJsonl).
 */
function rosterContentFromFile(file) {
	for (const event of parseJsonl(file)) {
		const message = event?.message ?? event;

		const content = readJsonString(message?.content);

		if (message?.customType === "subagent_roster" && content !== undefined) return content;
	}

	return null;
}

/** First roster payload across every session file, scanning in list order. */
export function findRosterContent(sessionDir) {
	for (const file of listJsonlFiles(sessionDir)) {
		const content = rosterContentFromFile(file);

		if (content !== null) return content;
	}

	return null;
}
