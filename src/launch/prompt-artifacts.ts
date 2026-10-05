import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { getSessionArtifactDir } from "../artifact-storage.ts";
import { parseJson, readJsonObject, readJsonString } from "../session/session-json.ts";

interface ArtifactContext {
	sessionManager: { getSessionId(): string };
	cwd: string;
}

interface SessionHeaderArtifactContext {
	id: string;
	cwd?: string;
}

function getArtifactDir(cwd: string, sessionId: string): string {
	return getSessionArtifactDir(cwd, sessionId);
}

function getSubagentArtifactPath(name: string, ctx: ArtifactContext, suffix = ""): string {
	const sessionId = ctx.sessionManager.getSessionId();
	const artifactDir = getArtifactDir(ctx.cwd, sessionId);
	const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);

	const safeName = name
		.toLowerCase()
		.replace(/[^a-z0-9\s-]/g, "")
		.replace(/\s+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "");

	return join(artifactDir, `context/${safeName || "subagent"}${suffix ? `-${suffix}` : ""}-${ts}.md`);
}

export function writeTaskArtifact(name: string, task: string, ctx: ArtifactContext): string {
	const artifactPath = getSubagentArtifactPath(name, ctx);
	mkdirSync(dirname(artifactPath), { recursive: true });
	writeFileSync(artifactPath, task, "utf8");

	return artifactPath;
}

function safeArtifactSessionId(value: string | undefined, fallback: string): string {
	const raw = value || fallback;
	const safe = raw.replace(/[^a-zA-Z0-9._-]/g, "-");

	return safe && safe !== "." && safe !== ".." ? safe : fallback;
}

function readSessionHeaderArtifactContext(sessionFile: string): SessionHeaderArtifactContext {
	const fallbackId = basename(sessionFile, ".jsonl");

	try {
		const firstLine = readFileSync(sessionFile, "utf8").split("\n", 1)[0];
		const header = readJsonObject(parseJson(firstLine));

		return {
			id: safeArtifactSessionId(readJsonString(header.id), fallbackId),
			cwd: readJsonString(header.cwd) || undefined,
		};
	} catch {
		return { id: fallbackId };
	}
}

export function writeResumeTaskArtifact(name: string, task: string, sessionFile: string, cwd: string): string {
	const header = readSessionHeaderArtifactContext(sessionFile);

	return writeTaskArtifact(name, task, {
		cwd: header.cwd ?? cwd,
		sessionManager: { getSessionId: () => header.id },
	});
}

export function writeSystemPromptArtifact(name: string, systemPrompt: string, ctx: ArtifactContext): string {
	const artifactPath = getSubagentArtifactPath(name, ctx, "sysprompt");
	mkdirSync(dirname(artifactPath), { recursive: true });
	writeFileSync(artifactPath, systemPrompt, "utf8");

	return artifactPath;
}
