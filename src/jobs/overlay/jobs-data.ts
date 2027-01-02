import type { TUI } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { OperatorStop } from "../../types.ts";
import type { Highlight } from "../../text/preview-rows.ts";
import type { MoveResult } from "./foreground-move-route.ts";
import type { SendResult } from "./job-message-route.ts";
import type { LogEvidence, LogSnapshot } from "./jobs-source.ts";
import type { ListedJob, MemberJobs } from "./jobs-tree.ts";

export interface JobsSignals {
	jobs: () => void;
	output: () => void;
}

export interface JobsData {
	own(): ListedJob[];
	members(): MemberJobs[];
	log(job: ListedJob): LogSnapshot;
	stop(job: ListedJob, reason: OperatorStop | undefined): "stopping" | "ended";
	// WARNING: send and move never reject: their routes turn every failure into an error result.
	send(job: ListedJob, text: string, evidence: LogEvidence, signal: AbortSignal): Promise<SendResult>;
	move(job: ListedJob, note: string, signal: AbortSignal): Promise<MoveResult>;
	subscribe(signals: JobsSignals): () => void;
	now(): number;
}

export interface JobsScheduler {
	every(ms: number, run: () => void): () => void;
	after(ms: number, run: () => void): () => void;
}

export interface JobsUi {
	tui: TUI;
	theme: Theme;
	highlight: Highlight;
	schedule: JobsScheduler;
	// WARNING: the notice says why an overlay opened for one stop closed without it.
	done: (notice?: string) => void;
}
