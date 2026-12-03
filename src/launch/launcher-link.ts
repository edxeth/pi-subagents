import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type LauncherState = { kind: "waiting" } | { kind: "linked" } | { kind: "gone"; exitCode: number | undefined };

type LauncherListener = (state: LauncherState) => void;

interface LauncherRecord {
	state: LauncherState;
	listeners: Set<LauncherListener>;
}

interface LauncherLinks {
	server: Server;
	folder: string;
	socketPath: string;
	broken: boolean;
	records: Map<string, LauncherRecord>;
}

declare global {
	var piSubagentsLauncherLinksV1: LauncherLinks | undefined;
}

export interface LauncherLinkAddress {
	socketPath: string;
	token: string;
}

const MAX_SOCKET_PATH_BYTES = 100;

const MAX_LINE_BYTES = 4096;

function setLauncherState(record: LauncherRecord, state: LauncherState) {
	record.state = state;

	for (const listener of Array.from(record.listeners)) listener(state);
}

function parseExitLine(line: string) {
	const match = /^exit (\d{1,3})$/.exec(line);

	return match ? Number(match[1]) : undefined;
}

function acceptLauncher(links: LauncherLinks, socket: Socket) {
	socket.unref();
	socket.setEncoding("utf8");
	let pending = "";
	let record: LauncherRecord | undefined;
	let exitCode: number | undefined;

	const takeLine = (line: string) => {
		if (!record) {
			record = links.records.get(line);

			if (!record || record.state.kind !== "waiting") {
				record = undefined;
				socket.destroy();

				return;
			}

			setLauncherState(record, { kind: "linked" });

			return;
		}

		exitCode = parseExitLine(line) ?? exitCode;
	};

	socket.on("data", (chunk: string) => {
		pending += chunk;
		let newline = pending.indexOf("\n");

		while (newline !== -1 && !socket.destroyed) {
			takeLine(pending.slice(0, newline));
			pending = pending.slice(newline + 1);
			newline = pending.indexOf("\n");
		}

		if (pending.length > MAX_LINE_BYTES) socket.destroy();
	});
	socket.on("error", () => {});
	socket.on("close", () => {
		if (record) setLauncherState(record, { kind: "gone", exitCode });
	});
}

function startLauncherLinks() {
	const folder = mkdtempSync(join(tmpdir(), "pi-subagent-link-"));
	const socketPath = join(folder, "launchers.sock");
	const server = createServer();

	const links: LauncherLinks = { server, folder, socketPath, broken: false, records: new Map() };

	server.on("connection", (socket) => acceptLauncher(links, socket));
	server.on("error", () => {
		links.broken = true;
	});
	server.listen(socketPath);
	server.unref();
	process.once("exit", () => rmSync(folder, { recursive: true, force: true }));

	return links;
}

function launcherLinks() {
	const current = globalThis.piSubagentsLauncherLinksV1;

	if (current && !current.broken) return current;

	if (current) {
		current.server.close();
		rmSync(current.folder, { recursive: true, force: true });
	}

	const links = startLauncherLinks();
	globalThis.piSubagentsLauncherLinksV1 = links;

	return links;
}

export function openLauncherLink(token: string) {
	let links: LauncherLinks;

	try {
		links = launcherLinks();
	} catch {
		return undefined;
	}

	if (Buffer.byteLength(links.socketPath) > MAX_SOCKET_PATH_BYTES || token.includes("\n")) return undefined;
	links.records.set(token, { state: { kind: "waiting" }, listeners: new Set() });

	return { socketPath: links.socketPath, token } satisfies LauncherLinkAddress;
}

export function followLauncher(token: string, listener: LauncherListener) {
	const record = globalThis.piSubagentsLauncherLinksV1?.records.get(token);

	if (!record) return undefined;
	record.listeners.add(listener);

	return {
		state: () => record.state,
		stop: () => record.listeners.delete(listener),
	};
}

export function forgetLauncherLink(token: string) {
	globalThis.piSubagentsLauncherLinksV1?.records.delete(token);
}
