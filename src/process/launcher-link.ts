import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { traceSubagentLaunch } from "../trace.ts";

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

// WARNING: equal to CHILD_QUIT_GRACE_MS in src/launch/process/run-child.mjs, which can import nothing. A healthy child ends its own subagents and captures their worktrees first (WORKTREE_CAPTURE_BUDGET_MS in src/child-run/shutdown.ts), so it is longer than that.
export const LAUNCHER_KILL_GRACE_MS = 12_000;

const MAX_SOCKET_PATH_BYTES = 100;

const MAX_LINE_LENGTH = 4096;

function setLauncherState(record: LauncherRecord, state: LauncherState) {
	record.state = state;

	for (const listener of Array.from(record.listeners)) listener(state);
}

function parseExitLine(line: string) {
	const match = /^exit (\d{1,3})$/.exec(line);

	return match ? Number(match[1]) : undefined;
}

export function createLineSplitter(maxLineLength: number) {
	let pending = "";
	let overflowed = false;

	return {
		push(chunk: string) {
			const lines: string[] = [];

			if (overflowed) return { lines, overflow: true };
			pending += chunk;
			let newline = pending.indexOf("\n");

			while (newline !== -1) {
				if (newline > maxLineLength) break;
				lines.push(pending.slice(0, newline));
				pending = pending.slice(newline + 1);
				newline = pending.indexOf("\n");
			}

			overflowed = newline > maxLineLength || (newline === -1 && pending.length > maxLineLength);

			return { lines, overflow: overflowed };
		},
	};
}

function acceptLauncher(links: LauncherLinks, socket: Socket) {
	socket.unref();
	socket.setEncoding("utf8");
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

	const splitter = createLineSplitter(MAX_LINE_LENGTH);

	socket.on("data", (chunk: string) => {
		const { lines, overflow } = splitter.push(chunk);

		for (const line of lines) {
			if (socket.destroyed) return;
			takeLine(line);
		}

		if (overflow) socket.destroy();
	});
	socket.on("error", () => {});
	socket.on("close", () => {
		if (record) setLauncherState(record, { kind: "gone", exitCode });
	});
}

const LINK_FOLDER_PREFIX = "pi-subagent-link-";

const SOCKET_NAME = "launchers.sock";

function fitsSocketPath(root: string) {
	return Buffer.byteLength(join(root, `${LINK_FOLDER_PREFIX}XXXXXX`, SOCKET_NAME)) <= MAX_SOCKET_PATH_BYTES;
}

const SOCKET_ROOT = fitsSocketPath(tmpdir()) ? tmpdir() : "/tmp";

function startLauncherLinks(root: string) {
	const folder = mkdtempSync(join(root, LINK_FOLDER_PREFIX));
	const socketPath = join(folder, SOCKET_NAME);
	const server = createServer();
	const removeFolder = () => rmSync(folder, { recursive: true, force: true });

	const links: LauncherLinks = { server, folder, socketPath, broken: false, records: new Map() };

	server.on("connection", (socket) => acceptLauncher(links, socket));
	server.on("error", () => {
		links.broken = true;
		server.close();
		removeFolder();
		process.off("exit", removeFolder);
	});
	process.once("exit", removeFolder);
	server.listen(socketPath);
	server.unref();

	return links;
}

function launcherLinks() {
	const current = globalThis.piSubagentsLauncherLinksV1;

	if (current && !current.broken) return current;

	const links = startLauncherLinks(SOCKET_ROOT);
	globalThis.piSubagentsLauncherLinksV1 = links;

	return links;
}

export function openLauncherLink(token: string) {
	if (token.includes("\n")) return undefined;
	let links: LauncherLinks;

	try {
		links = launcherLinks();
	} catch (error) {
		traceSubagentLaunch("launcher-link.unavailable", {
			token,
			error: error instanceof Error ? error.message : String(error),
		});

		return undefined;
	}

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
