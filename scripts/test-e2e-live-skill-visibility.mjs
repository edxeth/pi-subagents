#!/usr/bin/env node
// Live check: inline skill-visibility annotations (`=auto`, `=manual`) decide
// which skills a child lists to its model. Self-contained: the skills are
// fixtures written into the run's private config root, so the run depends on
// no skill installed on this machine.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import {
	buildRootPiEnv,
	getAssistantTexts,
	getUserText,
	listJsonlFiles,
	parseJsonl,
	setup,
} from "./live-test-common.mjs";
import { LIVE_PI_RUN_TIMEOUT_MS } from "./live-test-config.mjs";

const piBin = process.env.PI_E2E_PI_BIN ?? "pi";

const repoRoot = resolve(import.meta.dirname, "..");

const extensionSource = join(repoRoot, "src", "index.ts");

// Fixture skills. The prefix keeps them from clashing with a real skill. The
// flagged one sets `disable-model-invocation: true`, the flag that `=auto`
// must override and that keeps a plain entry unlisted.
const SKILL_FLAGGED = "pisv-fixture-flagged";

const SKILL_VISIBLE = "pisv-fixture-visible";

const SKILL_HIDEABLE = "pisv-fixture-hideable";

const FIXTURE_SKILLS = [
	{ name: SKILL_FLAGGED, disableModelInvocation: true },
	{ name: SKILL_VISIBLE, disableModelInvocation: false },
	{ name: SKILL_HIDEABLE, disableModelInvocation: false },
];

const prompt = [
	"The subagent tool is available in this session.",
	"Use exactly this sequence.",
	"Do not reply before all three tool calls have returned.",
	'Call subagent with name "sv-auto-child", agent "live-e2e-sv-auto", title "Skill visibility auto check", task "Reply with exactly SV_AUTO_DONE and nothing else.", and async false.',
	'Call subagent with name "sv-manual-child", agent "live-e2e-sv-manual", title "Skill visibility manual check", task "Reply with exactly SV_MANUAL_DONE and nothing else.", and async false.',
	'Call subagent with name "sv-plain-child", agent "live-e2e-sv-plain", title "Skill visibility baseline check", task "Reply with exactly SV_PLAIN_DONE and nothing else.", and async false.',
	'After all three tool calls return, reply with exactly "LIVE_E2E_SKILL_VISIBILITY_OK" and nothing else.',
	"Do not call any other tools.",
].join(" ");

const ctx = setup("skill-visibility");

const { configDir, agentsDir, extensionsDir, sessionDir, snapshotsDir } = ctx;

const skillsDir = join(configDir, "skills");

const probeExtensionFile = join(extensionsDir, "live-e2e-skill-vis-probe.ts");

function writeFixtureSkill({ name, disableModelInvocation }) {
	const dir = join(skillsDir, name);
	mkdirSync(dir, { recursive: true });
	const flag = disableModelInvocation ? "disable-model-invocation: true\n" : "";
	writeFileSync(
		join(dir, "SKILL.md"),
		`---\nname: ${name}\ndescription: Live skill visibility fixture ${name}.\n${flag}---\n\nFixture skill for the pi-subagents skill visibility live test.\n`,
		"utf8",
	);
}

function writeAgent(name, skills) {
	writeFileSync(
		join(agentsDir, `${name}.md`),
		`---\nname: ${name}\ndescription: Live skill visibility smoke test agent.\nauto-exit: true\nmode: background\nasync: false\nspawning: false\nextensions: ${probeExtensionFile}\nskills: ${skills}\n---\n\nReply with your marker exactly.`,
		"utf8",
	);
}

function hashSkillFiles() {
	const hashes = {};

	for (const { name } of FIXTURE_SKILLS) {
		const file = join(skillsDir, name, "SKILL.md");
		hashes[name] = createHash("sha256").update(readFileSync(file)).digest("hex");
	}

	return hashes;
}

function getParentEvents() {
	for (const file of listJsonlFiles(sessionDir)) {
		const events = parseJsonl(file);

		if (getUserText(events).includes("LIVE_E2E_SKILL_VISIBILITY_OK")) return { file, events };
	}

	return null;
}

function findChildSession(marker) {
	for (const file of listJsonlFiles(sessionDir)) {
		const events = parseJsonl(file);

		if (getUserText(events).includes("LIVE_E2E_SKILL_VISIBILITY_OK")) continue;

		if (!getUserText(events).includes(marker)) continue;

		return { file, events };
	}

	return null;
}

function readSnapshot(agentName) {
	const file = join(snapshotsDir, `${agentName}.txt`);

	if (!existsSync(file)) throw new Error(`Missing child system prompt snapshot for ${agentName}: ${file}`);

	return readFileSync(file, "utf8");
}

function assertSkill(childPrompt, name, advertised) {
	const present = childPrompt.includes(`<name>${name}</name>`);

	if (present !== advertised) {
		throw new Error(
			`Expected ${name} to be ${advertised ? "advertised in" : "hidden from"} the child prompt, but it was ${
				present ? "advertised" : "hidden"
			}.`,
		);
	}
}

try {
	for (const skill of FIXTURE_SKILLS) writeFixtureSkill(skill);

	writeAgent("live-e2e-sv-auto", `${SKILL_FLAGGED}=auto, ${SKILL_VISIBLE}`);

	writeAgent("live-e2e-sv-manual", `${SKILL_VISIBLE}, ${SKILL_HIDEABLE}=manual`);

	writeAgent("live-e2e-sv-plain", `${SKILL_VISIBLE}, ${SKILL_FLAGGED}`);

	// The probe loads after the mandatory subagent-done extension, so its
	// before_agent_start handler sees the prompt after the visibility rewrite.
	writeFileSync(
		probeExtensionFile,
		`import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export default function (pi: ExtensionAPI) {
  let captured = false;
  pi.on("before_agent_start", (event) => {
    if (captured) return;
    captured = true;
    const outDir = process.env.PI_E2E_SKILL_VIS_SNAPSHOT_DIR;
    const agent = process.env.PI_SUBAGENT_AGENT;
    if (!outDir || !agent) return;
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, agent + ".txt"), event.systemPrompt ?? "", "utf8");
  });
}
`,
		"utf8",
	);

	const skillHashesBefore = hashSkillFiles();

	// The e2e parent must behave like a top-level pi even when this script is
	// run from inside a subagent: inherited spawn grants, timeouts, and
	// orchestrator flags would otherwise reshape the launch under test.
	const parentEnv = { ...process.env };

	for (const key of Object.keys(parentEnv)) {
		if (key.startsWith("PI_SUBAGENT_") || key === "PI_DENY_TOOLS" || key === "PI_ORCHESTRATOR_MODE") {
			delete parentEnv[key];
		}
	}

	execFileSync(
		piBin,
		[
			"-p",
			"--model",
			ctx.model,
			// The e2e parent must only launch children: a model turn with write
			// tools in this cwd once edited repo source mid-test.
			"--tools",
			"subagent",
			"--no-extensions",
			"-e",
			extensionSource,
			"--session-dir",
			sessionDir,
			prompt,
		],
		{
			cwd: repoRoot,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			env: buildRootPiEnv(configDir, parentEnv, {
				PI_E2E_SKILL_VIS_SNAPSHOT_DIR: snapshotsDir,
				PI_SUBAGENT_PI_COMMAND: piBin,
			}),
			timeout: LIVE_PI_RUN_TIMEOUT_MS,
			killSignal: "SIGKILL",
		},
	);

	const parent = getParentEvents();

	if (!parent) throw new Error("Could not find parent session events.");

	if (!getAssistantTexts(parent.events).includes("LIVE_E2E_SKILL_VISIBILITY_OK")) {
		throw new Error("Parent did not produce LIVE_E2E_SKILL_VISIBILITY_OK.");
	}

	const childMarkers = {
		"sv-auto-child": "SV_AUTO_DONE",
		"sv-manual-child": "SV_MANUAL_DONE",
		"sv-plain-child": "SV_PLAIN_DONE",
	};

	for (const [child, marker] of Object.entries(childMarkers)) {
		const found = findChildSession(marker);

		if (!found) throw new Error(`Missing child session carrying task marker ${marker} (${child}).`);

		if (getAssistantTexts(found.events).length === 0) {
			throw new Error(`${child} never produced an assistant turn.`);
		}
	}

	assertSkill(readSnapshot("live-e2e-sv-auto"), SKILL_FLAGGED, true);
	assertSkill(readSnapshot("live-e2e-sv-auto"), SKILL_VISIBLE, true);
	assertSkill(readSnapshot("live-e2e-sv-manual"), SKILL_VISIBLE, true);
	assertSkill(readSnapshot("live-e2e-sv-manual"), SKILL_HIDEABLE, false);
	assertSkill(readSnapshot("live-e2e-sv-plain"), SKILL_VISIBLE, true);
	assertSkill(readSnapshot("live-e2e-sv-plain"), SKILL_FLAGGED, false);

	const skillHashesAfter = hashSkillFiles();

	for (const { name } of FIXTURE_SKILLS) {
		if (skillHashesBefore[name] !== skillHashesAfter[name]) {
			throw new Error(`SKILL.md for ${name} was modified during the live test.`);
		}
	}

	console.log("LIVE_E2E_SKILL_VISIBILITY_OK");
} finally {
	ctx.cleanup();
}
