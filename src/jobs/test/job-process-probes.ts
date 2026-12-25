import type { ProcessTools, ProcessToolsLoader } from "../background-job-group.ts";
import { createProcessGroupInspector } from "../../process/process-group-liveness.ts";
import { PS_IDENTITY_ARGS, type ProcessTableReader, readProcessRows } from "../../process/process-table.ts";
import { assert } from "../../../test/support/index.ts";
import { psWithoutTimeLimit } from "../../../test/support/job-waits.ts";

function toolsReading(readProcessTable: ProcessTableReader) {
	const processTools: ProcessTools = {
		inspector: createProcessGroupInspector({ readProcessTable }),
		readRows: () =>
			readProcessTable(PS_IDENTITY_ARGS).then(
				(table) => readProcessRows(table),
				() => undefined,
			),
	};

	return processTools;
}

export const patientTools: ProcessToolsLoader = async () => toolsReading(psWithoutTimeLimit);

export const stalledTools: ProcessToolsLoader = async () => ({
	inspector: { groupExists: () => true, knownStopped: () => false, mayHaveLiveMembers: () => new Promise(() => {}) },
	readRows: () => new Promise(() => {}),
});

export const failingTools: ProcessToolsLoader = async () => toolsReading(() => Promise.reject(new Error("ps failed")));

export const unavailableTools: ProcessToolsLoader = async () => {
	throw new Error("Cannot find module './process-group-liveness.ts'");
};

export function gatedTools() {
	let listings = 0;
	let open!: () => void;

	const gate = new Promise<void>((resolve) => {
		open = resolve;
	});

	const loader: ProcessToolsLoader = async () =>
		toolsReading(async (args) => {
			listings++;
			await gate;

			return psWithoutTimeLimit(args);
		});

	return { loader, listings: () => listings, open: () => open() };
}

export function heldTools(options: { scriptedStop?: boolean } = {}) {
	const pending: Array<{ resolve: (table: string) => void; reject: (error: Error) => void; args: readonly string[] }> =
		[];

	let openStopGate!: () => void;

	const stopGate = new Promise<false>((resolve) => {
		openStopGate = () => resolve(false);
	});

	const loader: ProcessToolsLoader = async () => {
		const tools = toolsReading(
			(args) =>
				new Promise<string>((resolve, reject) => {
					pending.push({ resolve, reject, args });
				}),
		);

		if (!options.scriptedStop) return tools;

		return {
			...tools,
			inspector: { groupExists: () => true, knownStopped: () => false, mayHaveLiveMembers: () => stopGate },
		};
	};

	return {
		loader,
		pending,
		openStopGate: () => openStopGate(),
		release: async () => {
			const read = pending.shift();

			assert.ok(read, "a listing is pending");
			read.resolve(await psWithoutTimeLimit(read.args));
		},
		fail: () => {
			const read = pending.shift();

			assert.ok(read, "a listing is pending");
			read.reject(new Error("ps failed"));
		},
	};
}
