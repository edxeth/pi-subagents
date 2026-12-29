import { basename, dirname, join } from "node:path";
import { directChildren, steersReport } from "../child-run/outstanding-work.ts";
import {
	type ChildStateSnapshot,
	getChildStateSidecarPath,
	readChildStateSidecar,
} from "../child-state/child-state-sidecar.ts";
import { currentChildState, type ProcessProbe } from "../observe/child-state-health.ts";
import { watchFolders } from "../session/folder-watch.ts";
import type { RunningSubagent } from "../types.ts";
import type { AlertMessage } from "./alert-message.ts";
import { alertKey, type SilentChild } from "./alerted-child.ts";
import {
	advanceSilence,
	childIdleLimitMs,
	type IdleAlertChain,
	type IdleAlertSetting,
	type SilenceClock,
} from "./idle-alerts.ts";
import { type ParkedAlertDetails, parkedMark, takeParkedAlert } from "./parked-child-alerts.ts";
import { type StreakAlertDetails, takeRepeatedCallAlert } from "./repeated-call-alerts.ts";
import { type SignOfLifeAlertDetails, takeSignOfLifeAlert, watchedForSignsOfLife } from "./sign-of-life-alerts.ts";
import { type SilentCallAlertDetails, silentCallMark, takeSilentCallAlert } from "./silent-call-alerts.ts";

export type ChildAlertDetails =
	| StreakAlertDetails
	| SilentCallAlertDetails
	| ParkedAlertDetails
	| SignOfLifeAlertDetails;

interface ChildAlertsSlot {
	alerted: Set<string>;
	chains: Map<string, IdleAlertChain>;
	silence: Map<string, SilenceClock>;
}

declare global {
	var piSubagentsChildAlertsV1: ChildAlertsSlot | undefined;
}

const slot: ChildAlertsSlot = (globalThis.piSubagentsChildAlertsV1 ??= {
	alerted: new Set(),
	chains: new Map(),
	silence: new Map(),
});

export interface IdleAlertOptions {
	setting: IdleAlertSetting;
	canMessage: boolean;
	now: number;
}

export function tickIdleClocks(probe: ProcessProbe, now: number) {
	const seen = new Set<string>();

	for (const child of directChildren()) {
		const state = currentChildState(child, readChildStateSidecar(child.sessionFile), probe);
		const progress = state && (silentCallMark(state) ?? parkedMark(child, state));
		const clock = advanceSilence(slot.silence.get(child.sessionFile), progress, now);
		seen.add(child.sessionFile);

		if (clock) slot.silence.set(child.sessionFile, clock);
		else slot.silence.delete(child.sessionFile);
	}

	for (const sessionFile of slot.silence.keys()) if (!seen.has(sessionFile)) slot.silence.delete(sessionFile);
}

export function signsOfLifeWatched() {
	return directChildren().some(watchedForSignsOfLife);
}

export function childSilenceCounts(setting: IdleAlertSetting) {
	return directChildren().some(
		(child) => slot.silence.has(child.sessionFile) && childIdleLimitMs(child, setting) !== undefined,
	);
}

function takeIdleAlert(child: RunningSubagent, state: ChildStateSnapshot, options: IdleAlertOptions) {
	const limitMs = childIdleLimitMs(child, options.setting);
	const clock = slot.silence.get(child.sessionFile);

	if (limitMs === undefined || !clock) return undefined;

	const silent: SilentChild = {
		child,
		state,
		clock,
		limitMs,
		chainOf(...subject) {
			const key = alertKey(child, state, ...subject);
			const chain = slot.chains.get(key) ?? { sent: 0 };
			slot.chains.set(key, chain);

			return chain;
		},
		canMessage: options.canMessage,
		now: options.now,
	};

	return takeSilentCallAlert(silent) ?? takeParkedAlert(silent);
}

export function takeDueAttentionAlerts(
	probe: ProcessProbe,
	options: IdleAlertOptions,
	most = Number.POSITIVE_INFINITY,
) {
	const taken: AlertMessage<ChildAlertDetails>[] = [];

	for (const child of directChildren()) {
		if (taken.length >= most) break;

		if (!steersReport(child)) continue;
		const state = currentChildState(child, readChildStateSidecar(child.sessionFile), probe);

		const frozen = takeSignOfLifeAlert(child, state, slot.alerted, options.now);

		if (frozen) taken.push(frozen);

		if (!state) continue;

		if (taken.length >= most) break;
		const streak = takeRepeatedCallAlert(child, state, slot.alerted);

		if (streak) taken.push(streak);

		if (taken.length >= most) break;
		const idle = takeIdleAlert(child, state, options);

		if (idle) taken.push(idle);
	}

	return taken;
}

export function watchChildStates(onChange: () => void) {
	let stateFiles = new Set<string>();

	const folders = watchFolders((folder, name) => {
		if (name === null || stateFiles.has(join(folder, name))) onChange();
	});

	return {
		sync() {
			const files = directChildren()
				.filter((child) => child.sessionFile)
				.map((child) => getChildStateSidecarPath(child.sessionFile));

			stateFiles = new Set(files.map((file) => join(dirname(file), basename(file))));

			return folders.sync(files.map((file) => dirname(file)));
		},
		close: () => folders.close(),
	};
}
