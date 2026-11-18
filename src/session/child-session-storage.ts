import type {
	ChildContextBoundaryEntryOptions,
	PersistedSubagentLaunchMetadata,
	SubagentSessionMode,
} from "./session-files.ts";
import {
	seedSubagentSessionFile,
	writeChildContextBoundaryEntry,
	writeSubagentExtensionEntry,
	writeSubagentLaunchMetadataEntryWhenReady,
	writeSubagentModelStateEntries,
} from "./session-files.ts";

export interface ChildSessionSeedOptions {
	sessionName?: string;
	activeLeafId?: string | null;
}

export class ChildSessionStorage {
	readonly path: string;

	constructor(path: string) {
		this.path = path;
	}

	seed(
		mode: Exclude<SubagentSessionMode, "standalone">,
		parentSessionFile: string,
		cwd: string,
		options?: ChildSessionSeedOptions,
	) {
		seedSubagentSessionFile(mode, parentSessionFile, this.path, cwd, options);
	}

	writeBoundary(options: ChildContextBoundaryEntryOptions, content: string) {
		writeChildContextBoundaryEntry(this.path, options, content);
	}

	writeExtensionEntry(extensions: string[] | undefined) {
		writeSubagentExtensionEntry(this.path, extensions);
	}

	writeModelState(metadata: Pick<PersistedSubagentLaunchMetadata, "model" | "thinking">) {
		writeSubagentModelStateEntries(this.path, metadata);
	}

	async writeLaunchMetadataWhenReady(metadata: PersistedSubagentLaunchMetadata, timeoutMs = 5000) {
		await writeSubagentLaunchMetadataEntryWhenReady(this.path, metadata, timeoutMs);
	}
}
