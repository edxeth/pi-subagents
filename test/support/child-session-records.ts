import type { SessionEntryLike } from "../../src/session/session.ts";
import { existsSync, writeFileSync } from "node:fs";
import { getTerminalAssistantSummary } from "../../src/child-run/watch/terminal-summary.ts";
import { resolveResumeLaunchMetadataForInvocation } from "../../src/resume/resume-invocation.ts";
import {
	type ChildSessionSeedOptions,
	type PersistedSubagentLaunchMetadata,
	seedSubagentSessionFile,
	type StoredSubagentLaunchMetadata,
	type SubagentSessionMode,
	writeSubagentLaunchMetadataEntry,
} from "../../src/session/session-files.ts";

export function seedChildSession(
	mode: Exclude<SubagentSessionMode, "standalone">,
	parentSessionFile: string,
	childSessionFile: string,
	cwd = process.cwd(),
	seedOptions?: ChildSessionSeedOptions,
) {
	seedSubagentSessionFile(mode, parentSessionFile, childSessionFile, cwd, seedOptions);
}

export async function writeLaunchMetadataEntry(path: string, metadata: PersistedSubagentLaunchMetadata) {
	if (!existsSync(path)) {
		const header = { type: "session", version: 3, id: "child", timestamp: metadata.timestamp, cwd: metadata.cwd };
		writeFileSync(path, `${JSON.stringify(header)}\n`);
	}

	writeSubagentLaunchMetadataEntry(path, metadata);
}

export function terminalSummaryAfterLaunch(entries: SessionEntryLike[], launchEntryCount: number) {
	return getTerminalAssistantSummary(entries.slice(launchEntryCount));
}

export function resumeLaunchMetadataFor(
	metadata: StoredSubagentLaunchMetadata | undefined,
	requestedModel: string | undefined,
	modelRegistry?: Parameters<typeof resolveResumeLaunchMetadataForInvocation>[3],
	requestedThinking?: string,
) {
	return resolveResumeLaunchMetadataForInvocation(metadata, requestedModel, requestedThinking, modelRegistry);
}
