import type { SubagentParamsInput, SubagentResult } from "../../types.ts";
import { isVerifiedRunFinal } from "./run-finality.ts";
import { isLegacyVerifiedRun, type VerifiedRunManifest, type VerifiedRunSelection } from "./types.ts";

export function verifiedRunToSubagentResult(
	manifest: VerifiedRunManifest,
	runDir: string,
	params: Pick<SubagentParamsInput, "name" | "task">,
	startTime: number,
) {
	const result = manifest.result;
	const elapsed = (Date.now() - startTime) / 1000;

	if (!result) {
		return {
			name: params.name,
			task: params.task,
			summary: `llm-as-a-verifier run ${manifest.runId} is ${manifest.state} with no recorded result.`,
			exitCode: 1,
			elapsed,
			errorMessage: `run ${manifest.state} without a result`,
			sessionFile: manifest.request.candidates[0]?.sessionFile,
		} satisfies SubagentResult;
	}

	if (result.ok && result.selection) {
		const selection = result.selection;
		const handoff = isLegacyVerifiedRun(manifest) || !result.handoff ? "" : `\n\n${result.handoff.text}`;
		const footer = verificationFooter(manifest, selection, runDir);

		return {
			name: params.name,
			task: params.task,
			summary: `${selection.winnerReport}${handoff}${footer}`,
			summarySource: "subagent",
			sessionFile: selection.winnerSessionFile,
			exitCode: 0,
			elapsed,
		} satisfies SubagentResult;
	}

	const branches = isLegacyVerifiedRun(manifest) ? "" : attemptBranchesFooter(manifest, runDir);

	return {
		name: params.name,
		task: params.task,
		summary: `${result.failure?.message ?? `llm-as-a-verifier run ${manifest.runId} failed.`}${branches}`,
		exitCode: 1,
		elapsed,
		errorMessage: result.failure ? `${result.failure.code}: ${result.failure.message}` : "run failed",
	} satisfies SubagentResult;
}

function attemptLocations(manifest: VerifiedRunManifest, exclude: number | null) {
	const finals = manifest.result?.attempts;

	return manifest.request.candidates
		.filter((spec) => spec.index !== exclude)
		.map((spec) => {
			const final = finals?.find((attempt) => attempt.index === spec.index);
			const keptFolder = final === undefined || final.outcome !== "removed";
			const stopRescue = manifest.candidates.find((runtime) => runtime.index === spec.index)?.rescue?.branch;
			const rescueBranch = final?.rescueBranch ?? stopRescue;
			const rescue = rescueBranch ? `, rescue branch \`${rescueBranch}\`` : "";

			return `w${spec.index} \`${spec.internalBranch}\`${rescue}${keptFolder ? `, folder ${spec.worktree}` : ""}`;
		});
}

function attemptBranchesFooter(manifest: VerifiedRunManifest, runDir: string) {
	const final = isVerifiedRunFinal(manifest);

	const intro = final
		? "no winner was handed back; the attempt branches stay"
		: "the run is not final; every attempt folder and branch stays until it is";

	return `\n\n[llm-as-a-verifier ${manifest.runId}: ${intro}: ${attemptLocations(manifest, null).join("; ")}; artifacts ${runDir}]`;
}

function handbackLine(manifest: VerifiedRunManifest, selection: VerifiedRunSelection) {
	const runnersUp = attemptLocations(manifest, selection.winnerIndex);
	const others = runnersUp.length > 0 ? `; the other attempts' branches stay: ${runnersUp.join("; ")}` : "";

	return `winner handed back on branch \`${selection.winnerBranch}\`, nothing was staged in the parent checkout${others}`;
}

function stagedLine(manifest: VerifiedRunManifest, selection: VerifiedRunSelection) {
	const apply = manifest.result?.apply;

	if (!apply) return `winner kept on branch \`${selection.winnerBranch}\``;

	return apply.applied
		? `winner changes staged — inspect \`git diff --staged\`; undo only if the user asks: \`git reset --hard ${manifest.request.baseCommit}\``
		: `winner not applied (${apply.code}); kept on branch \`${selection.winnerBranch}\``;
}

function verificationFooter(manifest: VerifiedRunManifest, selection: VerifiedRunSelection, runDir: string) {
	const usage = selection.usage;

	const winnerLine = isLegacyVerifiedRun(manifest)
		? stagedLine(manifest, selection)
		: handbackLine(manifest, selection);

	return (
		`\n\n[llm-as-a-verifier ${manifest.runId}: winner w${selection.winnerIndex} of ` +
		`${manifest.request.candidateCount} attempts (${selection.distinctCandidates} distinct), ` +
		`rank ${selection.winnerScore.toFixed(3)}, criteria ${selection.criteria.join("+")}, ` +
		`verifier ${selection.model} (${usage.calls} calls, ${usage.inputTokens} in / ${usage.outputTokens} out tokens)\n` +
		`${winnerLine}; artifacts ${runDir}]`
	);
}

export function provenanceNoticeText(manifest: VerifiedRunManifest, runDir: string) {
	const result = manifest.result;
	const origin = `(origin session ${manifest.request.parentSessionId ?? "unknown"}; this session is not a recipient)`;
	const tail = `The report and ranking stay with the run: ${runDir}`;

	if (isLegacyVerifiedRun(manifest)) {
		if (!result?.apply?.applied) return null;

		return (
			`[llm-as-a-verifier ${manifest.runId}] A detached supervisor staged this run's winner in this repository ` +
			`${origin}. Inspect \`git diff --staged\`. ${tail}`
		);
	}

	if (!result?.handoff) return null;

	return (
		`[llm-as-a-verifier ${manifest.runId}] A detached supervisor handed back this run's winner on branch ` +
		`\`${result.handoff.branch}\` in this repository ${origin}. Nothing was staged in any checkout. ${tail}`
	);
}
