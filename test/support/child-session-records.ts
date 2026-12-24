import { getTerminalAssistantSummary } from "../../src/agents/titles.ts";
import { resolveResumeLaunchMetadataForInvocation } from "../../src/resume/resume-invocation.ts";
import { ChildSessionStorage } from "../../src/session/child-session-storage.ts";
import {
	type PersistedSubagentLaunchMetadata,
	type StoredSubagentLaunchMetadata,
	type SubagentSessionMode,
	writeSubagentLaunchMetadataEntryWhenReady,
} from "../../src/session/session-files.ts";
import type { SessionEntryLike } from "../../src/types.ts";

export function seedChildSession(
	mode: Exclude<SubagentSessionMode, "standalone">,
	parentSessionFile: string,
	childSessionFile: string,
	cwd = process.cwd(),
	seedOptions?: {
		sessionName?: string;
		activeLeafId?: string | null;
	},
) {
	new ChildSessionStorage(childSessionFile).seed(mode, parentSessionFile, cwd, seedOptions);
}

export async function writeLaunchMetadataEntry(path: string, metadata: PersistedSubagentLaunchMetadata) {
	await writeSubagentLaunchMetadataEntryWhenReady(path, metadata, 0);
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
