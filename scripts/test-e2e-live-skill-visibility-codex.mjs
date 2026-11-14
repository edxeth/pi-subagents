#!/usr/bin/env node
// Live check: skill-visibility annotations in a child whose tool set replaces
// Pi's native tools (no `read`). The runtime corrects the structured skill
// list in place, so a dialect extension — which rebuilds its own skills block
// from that list and filters the manual flag itself — must inherit the
// annotations through its own render, and the prompt must stay clean (no core
// block leaked, no leftovers).
//
// Self-contained: the run uses a private config root with fixture skills, and
// a fixture extension stands in for the codex dialect of
// `@howaboua/pi-codex-conversion`. The fixture reproduces only what this check
// depends on: it registers `exec_command` and `write_stdin` (stubs; the child
// never needs them) so the child's tool set has neither `read` nor `bash`
// and Pi renders no skills block of its own, and in `before_agent_start` it
// renders a `skills_instructions` section from
// `systemPromptOptions.skills`, dropping every skill whose
// `disableModelInvocation` is set. The real package does the same in
// `promptSkillsFromStructuredSkills` (dist/prompt/build-system-prompt.js);
// version 5.0.0 names its section `skill_catalog`, older versions
// `skills_instructions`.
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

const AGENT_AUTO = "live-e2e-cx-auto";

const AGENT_MANUAL = "live-e2e-cx-manual";

// Fixture skills. The prefix keeps them from clashing with a real skill. The
// flagged one sets `disable-model-invocation: true`.
const SKILL_VISIBLE = "pisv-cx-fixture-visible";

const SKILL_FLAGGED = "pisv-cx-fixture-flagged";

const SKILL_CONTROL = "pisv-cx-fixture-control";

const FIXTURE_SKILLS = [
	{ name: SKILL_VISIBLE, disableModelInvocation: false },
	{ name: SKILL_FLAGGED, disableModelInvocation: true },
	{ name: SKILL_CONTROL, disableModelInvocation: false },
];

const prompt = [
	"The subagent tool is available in this session.",
	"Use exactly this sequence.",
	"Do not reply before both tool calls have returned.",
	`Call subagent with name "cx-auto-child", agent "${AGENT_AUTO}", title "Codex auto check", task "Reply with exactly CX_AUTO_DONE and nothing else.", and async false.`,
	`Call subagent with name "cx-manual-child", agent "${AGENT_MANUAL}", title "Codex manual check", task "Reply with exactly CX_MANUAL_DONE and nothing else.", and async false.`,
	'After both tool calls return, reply with exactly "LIVE_E2E_SV_CODEX_OK" and nothing else.',
	"Do not call any other tools.",
].join(" ");

const ctx = setup("sv-codex");

const { configDir, agentsDir, extensionsDir, sessionDir, snapshotsDir } = ctx;

const skillsDir = join(configDir, "skills");

const dialectExtensionFile = join(extensionsDir, "live-e2e-sv-codex-dialect.ts");

const probeExtensionFile = join(extensionsDir, "live-e2e-sv-codex-probe.ts");

const MARKER_AGENTS = [
	["CX_AUTO_DONE", AGENT_AUTO],
	["CX_MANUAL_DONE", AGENT_MANUAL],
];

function writeFixtureSkill({ name, disableModelInvocation }) {
	const dir = join(skillsDir, name);
	mkdirSync(dir, { recursive: true });
	const flag = disableModelInvocation ? "disable-model-invocation: true\n" : "";
	writeFileSync(
		join(dir, "SKILL.md"),
		`---\nname: ${name}\ndescription: Live codex skill visibility fixture ${name}.\n${flag}---\n\nFixture skill for the pi-subagents codex skill visibility live test.\n`,
		"utf8",
	);
}

function writeAgent(name, skills) {
	writeFileSync(
		join(agentsDir, `${name}.md`),
		`---\nname: ${name}\ndescription: Live codex skill visibility probe agent.\nauto-exit: true\nmode: background\nasync: false\nspawning: false\ntools: exec_command, write_stdin\nextensions: ${dialectExtensionFile}, ${probeExtensionFile}\nskills: ${skills}\n---\n\nReply with your marker exactly.`,
		"utf8",
	);
}

function hashSkillFiles() {
	const hashes = {};

	for (const { name } of FIXTURE_SKILLS) {
		hashes[name] = createHash("sha256")
			.update(readFileSync(join(skillsDir, name, "SKILL.md")))
			.digest("hex");
	}

	return hashes;
}

function readSnapshot(agentName) {
	const file = join(snapshotsDir, `${agentName}.txt`);

	if (!existsSync(file)) throw new Error(`Missing snapshot for ${agentName}: ${file}`);

	return readFileSync(file, "utf8");
}

try {
	for (const skill of FIXTURE_SKILLS) writeFixtureSkill(skill);

	// Stand-in for the codex dialect (see the header): native-tool replacement
	// plus a skills block rebuilt from the structured list with its own flag
	// filter.
	writeFileSync(
		dialectExtensionFile,
		`import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

function fixtureTool(name: string) {
  return {
    name,
    label: name,
    description: "Live-test fixture stand-in for the codex " + name + " tool; it runs nothing.",
    parameters: Type.Object({}),
    async execute() {
      return { content: [{ type: "text" as const, text: name + " is a live-test fixture and runs nothing." }], details: {} };
    },
  };
}

export default function (pi: ExtensionAPI) {
  pi.registerTool(fixtureTool("exec_command"));
  pi.registerTool(fixtureTool("write_stdin"));
  pi.on("before_agent_start", (event) => {
    const options = event.systemPromptOptions;
    const listed = options.skills.filter((skill) => !skill.disableModelInvocation);
    if (listed.length === 0) {
      delete options.sections.skills_instructions;
      return;
    }
    options.sections.skills_instructions = [
      "Read skills named by the user or matching the task; resolve relative paths from the skill directory and load needed references",
      ...listed.map((skill) => "- " + skill.name + ": " + skill.description + " (file: " + skill.filePath + ")"),
    ].join("\\n");
  });
}
`,
		"utf8",
	);

	// Listed after the dialect fixture, so this handler sees the final chained
	// prompt once the dialect has rebuilt the skills section.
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
    const outDir = process.env.PI_E2E_SV_CODEX_SNAPSHOT_DIR;
    const agent = process.env.PI_SUBAGENT_AGENT;
    if (!outDir || !agent) return;
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, agent + ".txt"), event.systemPrompt ?? "", "utf8");
  });
}
`,
		"utf8",
	);

	writeAgent(AGENT_AUTO, `${SKILL_VISIBLE}, ${SKILL_FLAGGED}=auto`);
	// The control skill is the positive control: visible, unannotated, must
	// stay listed — without it an all-filtered leg passes vacuously.
	writeAgent(AGENT_MANUAL, `${SKILL_VISIBLE}=manual, ${SKILL_FLAGGED}, ${SKILL_CONTROL}`);

	const before = hashSkillFiles();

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
				PI_E2E_SV_CODEX_SNAPSHOT_DIR: snapshotsDir,
				PI_SUBAGENT_PI_COMMAND: piBin,
			}),
			timeout: LIVE_PI_RUN_TIMEOUT_MS,
			killSignal: "SIGKILL",
		},
	);

	let parent = null;

	for (const file of listJsonlFiles(sessionDir)) {
		const events = parseJsonl(file);

		if (getUserText(events).includes("LIVE_E2E_SV_CODEX_OK")) parent = { file, events };
	}

	if (!parent) throw new Error("Could not find the parent session.");

	if (!getAssistantTexts(parent.events).includes("LIVE_E2E_SV_CODEX_OK")) {
		throw new Error("Parent did not produce LIVE_E2E_SV_CODEX_OK.");
	}

	for (const [marker, agent] of MARKER_AGENTS) {
		const found = listJsonlFiles(sessionDir).find((file) => {
			const events = parseJsonl(file);

			return getUserText(events).includes(marker) && !getUserText(events).includes("LIVE_E2E_SV_CODEX_OK");
		});

		if (!found) throw new Error(`Missing child session carrying ${marker} (${agent}).`);

		if (getAssistantTexts(parseJsonl(found)).length === 0) throw new Error(`${agent} never produced a turn.`);
	}

	// The dialect renders its own skills block from the structured skill
	// list; the runtime corrects that list in place, so the annotations must
	// flow through the dialect's own flag filter.
	const auto = readSnapshot(AGENT_AUTO);
	const manual = readSnapshot(AGENT_MANUAL);

	const checks = [
		[auto.includes("<skills_instructions>"), "cx-auto: codex skills block present"],
		[auto.includes(`${SKILL_VISIBLE}:`), "cx-auto: visible skill listed"],
		[auto.includes(`${SKILL_FLAGGED}:`), "cx-auto: =auto advertises the flagged skill through the dialect"],
		[!auto.includes("<available_skills>"), "cx-auto: no core skills block leaked"],
		[manual.includes("<skills_instructions>"), "cx-manual: codex skills block present"],
		[manual.includes(`${SKILL_CONTROL}:`), "cx-manual: positive control listed"],
		[!manual.includes(`${SKILL_VISIBLE}:`), "cx-manual: =manual hides the skill through the dialect"],
		[!manual.includes(`${SKILL_FLAGGED}:`), "cx-manual: flagged skill stays filtered"],
		[!manual.includes("<available_skills>"), "cx-manual: no core skills block leaked"],
	];

	for (const [ok, label] of checks) {
		if (!ok) throw new Error(`FAILED: ${label}`);
		console.log(`ok - ${label}`);
	}

	const after = hashSkillFiles();

	for (const { name } of FIXTURE_SKILLS) {
		if (before[name] !== after[name]) throw new Error(`SKILL.md for ${name} was modified during the live test.`);
	}

	console.log("LIVE_E2E_SV_CODEX_OK");
} finally {
	ctx.cleanup();
}
