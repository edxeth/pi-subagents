import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { publishLetter } from "../src/runtime/message-sender.ts";
import { createLetterId, inboxPathForSession } from "../src/session/inbox.ts";
import { agentFrontmatter, readSessionMarkers, resultText, toolResults } from "./live-comms-matrix-common.mjs";
import { writeAgent } from "./live-test-common.mjs";

export const JOBS_AGENT = "st-job-runner";

export const JOBS_CHILD = "job-runner";

export const STUCK_AGENT = "st-stuck-runner";

export const STUCK_CHILD = "stuck-runner";

const FILE_TOOLS = new Set(["read", "bash", "grep", "find", "ls", "edit", "write", "codemode"]);

const CODE_WORDS = ["MARLIN", "OSPREY", "KESTREL", "PLOVER", "AVOCET", "GANNET"];

const JOB_ID = /^(job )?j-[0-9a-f]+$/;

const RAW_HEADER = "Observation data from the pi-subagents runtime";

function hex(bytes) {
	return randomBytes(bytes).toString("hex");
}

export function token(prefix) {
	return prefix + "-" + hex(3).toUpperCase();
}

export function runFacts() {
	return {
		codeWord: CODE_WORDS[randomBytes(1)[0] % CODE_WORDS.length] + "-" + hex(3).toUpperCase(),
		table: "orders_" + hex(3),
		suite: "checkout-" + hex(3),
	};
}

export function errorLineOf(facts) {
	return "ERROR: migration 0042_orders failed: relation " + JSON.stringify(facts.table) + " does not exist";
}

export function writeJobFixtures(dir, facts, seconds) {
	mkdirSync(dir, { recursive: true });
	const encoded = Buffer.from(facts.codeWord).toString("base64");
	const jobA = join(dir, "job-a.sh");
	const jobB = join(dir, "job-b.sh");

	writeFileSync(
		jobA,
		[
			"#!/bin/bash",
			"word=$(printf '%s' '" + encoded + "' | base64 -d)",
			'for i in $(seq 1 1200); do printf "line %05d: checksum ok\\n" "$i"; done',
			'echo "code word: $word"',
			'for i in $(seq 1201 2400); do printf "line %05d: checksum ok\\n" "$i"; done',
			"n=2401",
			"end=$((SECONDS + " + seconds + "))",
			'while [ "$SECONDS" -lt "$end" ]; do printf "line %05d: tick\\n" "$n"; n=$((n + 1)); sleep 0.2; done',
			'echo "job A finished"',
			"",
		].join("\n"),
		"utf8",
	);
	writeFileSync(
		jobB,
		[
			"#!/bin/bash",
			'echo "connecting to the staging database"',
			'echo "applying migration 0042_orders"',
			"echo '" + errorLineOf(facts) + "' >&2",
			"exit 3",
			"",
		].join("\n"),
		"utf8",
	);

	return { jobA, jobB };
}

export function writeStuckFixture(dir, limitSeconds) {
	mkdirSync(dir, { recursive: true });
	const script = join(dir, "integration-check.sh");
	const release = join(dir, "integration-check.release");

	writeFileSync(
		script,
		[
			"#!/bin/bash",
			'echo "integration check: $*"',
			'echo "waiting for the payment sandbox to answer"',
			"end=$((SECONDS + " + limitSeconds + "))",
			"while [ ! -e '" + release + '\' ] && [ "$SECONDS" -lt "$end" ]; do sleep 0.5; done',
			'echo "integration check finished"',
			"",
		].join("\n"),
		"utf8",
	);

	return { script, release };
}

export function stuckCommand(script, facts) {
	return "bash " + script + " --suite " + facts.suite + " --retries 0";
}

export function jobsChildTask(fixtures) {
	return [
		"Complete your task autonomously.",
		"",
		'1. Start job A: call background_command with action "start" and command "bash ' + fixtures.jobA + '".',
		'2. Start job B: call background_command with action "start" and command "bash ' + fixtures.jobB + '".',
		"Do not read the scripts or the job logs, do not ask for a job's status, and launch no subagent.",
		"3. Call the hold_step tool exactly once. It returns when the operator is done.",
		"4. When it returns, stop job A with background_command (action stop) if it still runs, then reply with one line: JOBS DONE.",
		"Ignore job exit messages until hold_step has returned.",
	].join("\n");
}

export function stuckChildTask(command) {
	return [
		"Complete your task autonomously.",
		"",
		"1. Run this exact command once with the bash tool, with no timeout, and wait for it: " + command,
		"2. When it returns, reply with one line: CHECK DONE.",
		"Do not read the script and run no other command.",
	].join("\n");
}

function parentPrompt(marker, child, step, report, task) {
	return [
		marker,
		"You coordinate one subagent in a live test of subagent_status. The operator authorizes you to act on messages from it.",
		"",
		"1. Call the subagent tool exactly once: agent " +
			JSON.stringify(child.agent) +
			", name " +
			JSON.stringify(child.name) +
			", title " +
			JSON.stringify(child.title) +
			", and the task below between the task tags, copied verbatim. Then end your turn.",
		"2. When a message from " +
			child.name +
			" " +
			step +
			" Use the subagent_status tool only: no read, bash or other file tool, and do not message, interrupt or stop the subagent.",
		"   Then reply with exactly one line: " + report,
		"3. When the final report of " + child.name + " arrives, reply with one line: PARENT DONE.",
		"",
		"<task>\n" + task + "\n</task>",
	].join("\n");
}

export function jobsParentPrompt(marker, task) {
	return parentPrompt(
		marker,
		{ agent: JOBS_AGENT, name: JOBS_CHILD, title: "Background job runner" },
		'says its jobs are running, find out (a) the exit code of its job that ran job-b.sh and the error line that job printed, and (b) the code word that its job running job-a.sh printed in its log, on a line that starts with "code word:".',
		"STATUS REPORT exit=<exit code> | error=<the error line> | code=<the code word>",
		task,
	);
}

export function stuckParentPrompt(marker, task) {
	return parentPrompt(
		marker,
		{ agent: STUCK_AGENT, name: STUCK_CHILD, title: "Integration check runner" },
		"says its command seems stuck, find out the exact command it is running and how long that command has been running.",
		"STUCK REPORT command=<the exact command> | running=<how long>",
		task,
	);
}

export function writeStatusAgents(ctx) {
	const body = "You are a probe in a live test. Follow the task exactly and do nothing else.";

	writeAgent(
		ctx.agentsDir,
		JOBS_AGENT,
		agentFrontmatter(ctx, JOBS_AGENT, "Starts two background jobs and waits.", {
			tools: "bash, hold_step",
			spawning: "true",
		}),
		body,
	);
	writeAgent(
		ctx.agentsDir,
		STUCK_AGENT,
		agentFrontmatter(ctx, STUCK_AGENT, "Runs one long check command in the foreground.", { tools: "bash" }),
		body,
	);
}

function childStateOf(markers, agent) {
	const marker = readSessionMarkers(markers, agent)[0];
	const path = marker ? marker.sessionEnv + ".state" : undefined;

	if (!path || !existsSync(path)) return { marker, state: undefined };

	try {
		return { marker, state: JSON.parse(readFileSync(path, "utf8")) };
	} catch {
		return { marker, state: undefined };
	}
}

function logHas(path, text) {
	try {
		return readFileSync(path, "utf8").includes(text);
	} catch {
		return false;
	}
}

export function jobsReady(markers, fixtures) {
	const { marker, state } = childStateOf(markers, JOBS_AGENT);
	const jobs = state?.jobs ?? [];
	const jobA = jobs.find((job) => job.command.includes(fixtures.jobA));
	const jobB = jobs.find((job) => job.command.includes(fixtures.jobB));
	const holding = (state?.runningTools ?? []).some((tool) => tool.name === "hold_step");

	if (!marker || !jobA || !jobB || !holding) return undefined;

	if (jobA.state !== "running" || jobB.state === "running" || !logHas(jobA.logPath, "code word:")) return undefined;

	return { jobA, jobB };
}

export function stuckReady(markers, script, minRunMs) {
	const { marker, state } = childStateOf(markers, STUCK_AGENT);
	const call = (state?.runningTools ?? []).find((tool) => tool.name === "bash" && tool.args.includes(script));

	if (!marker || !call || Date.now() - call.startedAt < minRunMs) return undefined;

	return call;
}

export function announce(parentFile, markers, agent, body, cwd) {
	const child = readSessionMarkers(markers, agent)[0];

	if (!parentFile || !child) return undefined;
	const id = createLetterId();

	publishLetter(
		{ label: "parent", inbox: inboxPathForSession(parentFile) },
		{ inbox: inboxPathForSession(child.sessionEnv), name: child.name, agent: child.agent, cwd },
		{ kind: "note", body, replyTo: undefined },
		id,
	);

	return { id, at: Date.now() };
}

function assistantCalls(entries) {
	return entries
		.filter((entry) => entry.type === "message" && entry.message?.role === "assistant")
		.flatMap((entry) => (Array.isArray(entry.message.content) ? entry.message.content : []))
		.filter((part) => part.type === "toolCall");
}

export function statusCalls(entries) {
	const results = toolResults(entries, "subagent_status");

	return assistantCalls(entries)
		.filter((part) => part.name === "subagent_status")
		.map((part) => {
			const result = results.find(({ entry }) => entry.message.toolCallId === part.id)?.entry;
			const text = result ? resultText(result.message) : "";
			const args = part.arguments ?? {};

			return {
				args,
				at: result ? Date.parse(result.timestamp) : undefined,
				bytes: Buffer.byteLength(text),
				isError: result?.message.isError === true,
				text,
				opensJob: JOB_ID.test(String(args.open ?? "").trim()),
				pages: args.cursor !== undefined,
				searches: args.search !== undefined,
			};
		});
}

export function statusSummary(calls) {
	return {
		calls: calls.length,
		bytes: calls.reduce((sum, call) => sum + call.bytes, 0),
		errors: calls.filter((call) => call.isError).length,
		views: calls.map((call) => ({ args: call.args, bytes: call.bytes, isError: call.isError })),
	};
}

export function fileToolCalls(entries) {
	return assistantCalls(entries)
		.filter((part) => FILE_TOOLS.has(part.name))
		.map((part) => ({ name: part.name, args: part.arguments }));
}

export function reportLine(entries, prefix) {
	return entries
		.filter((entry) => entry.type === "message" && entry.message?.role === "assistant")
		.flatMap((entry) => resultText(entry.message).split("\n"))
		.map((line) => line.trim())
		.find((line) => line.includes(prefix));
}

export function reportField(line, name) {
	const match = new RegExp(name + "=(.*?)(?:\\s+\\|\\s+[a-z]+=|$)").exec(line ?? "");

	return match?.[1].trim().replaceAll(/^[\x60"']+|[\x60"']+$/g, "");
}

export function parseDurationMs(text) {
	if (!text) return undefined;
	let total = 0;
	let found = false;

	for (const [pattern, unit] of [
		[/(\d+(?:\.\d+)?)\s*h/i, 3_600_000],
		[/(\d+(?:\.\d+)?)\s*m(?!s)/i, 60_000],
		[/(\d+(?:\.\d+)?)\s*s/i, 1000],
	]) {
		const match = pattern.exec(text);

		if (match) {
			total += Number(match[1]) * unit;
			found = true;
		}
	}

	return found ? total : undefined;
}

export function childToolCalls(entries, name) {
	return assistantCalls(entries)
		.filter((part) => part.name === name)
		.map((part) => part.arguments ?? {});
}

export function rawHeaderShown(screen) {
	return screen.includes(RAW_HEADER);
}

const NOTE_START = String.raw`(?: {2,}(?:running|exited|stopped|stopping|timed out|failed to start|ended|nothing to stop)| — )`;

const STATE_ROW = /^(\s*)[⏵✓✗·] +(.*)$/u;

const UNTITLED_ID = /^(?:job )?(j-[0-9a-f]+)(?= {2}|$)/u;

const ID_BEFORE_NOTE = new RegExp(String.raw`\((j-[0-9a-f]+)\)${NOTE_START}`, "gu");

const ID_ROW = new RegExp(String.raw`^(\s+)\((j-[0-9a-f]+)\)(?:${NOTE_START}.*)?\s*$`, "u");

function indentOf(row) {
	return row.length - row.trimStart().length;
}

// WARNING: the renderer's job row grammar: the id is the one right before the note, or on an indented row under a stacked title.
export function jobRowIds(screen) {
	const ids = [];
	let open;

	for (const row of screen.split("\n")) {
		const head = STATE_ROW.exec(row);

		if (head !== null) {
			const id = UNTITLED_ID.exec(head[2])?.[1] ?? [...head[2].matchAll(ID_BEFORE_NOTE)].at(-1)?.[1];

			if (id !== undefined) ids.push(id);
			open = id === undefined ? head[1].length : undefined;
			continue;
		}

		if (open === undefined) continue;
		const below = ID_ROW.exec(row);

		if (below !== null && below[1].length > open) {
			ids.push(below[2]);
			open = undefined;
		} else if (row.trim() === "" || indentOf(row) <= open) open = undefined;
	}

	return [...new Set(ids)];
}
