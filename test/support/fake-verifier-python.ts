import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	isJsonObject,
	parseJson,
	readJsonBoolean,
	readJsonNumber,
	readJsonObject,
	readJsonString,
	type JsonObject,
	type JsonValue,
} from "../../src/session/session-json.ts";

/**
 * A faithful stand-in for the managed verifier runtime, written in Node so the
 * unit suites need neither Python nor network. One executable answers every
 * call the code makes into that runtime (`src/vf/verifier/venv.ts`,
 * `src/vf/verifier/bridge.ts`):
 *
 * - `uv venv DIR`, `uv pip install --python PY llm-verifier==V` (the uv provisioner);
 * - `python3 -m venv DIR`, `PY -m pip install ... llm-verifier==V` (the python3-venv provisioner);
 * - `PY -c "import llm_verifier; print(llm_verifier.__version__)"` (install validation);
 * - `PY <runner.py>` with one NDJSON request on stdin: the runner protocol of
 *   `src/vf/verifier/runner.py` (preview, probe, select, exit codes, error
 *   kinds) against its mock backend seam (`mockVerifier`), scored the way
 *   llm-verifier scores that mock (letter distributions, Bradley-Terry pivot
 *   tournament, score cache). A request without `mockVerifier` and with
 *   credentials fails as a capability error: the fake has no real backend.
 *
 * The real runtime stays covered by `npm run test:live-verifier-runtime`,
 * which runs the shared bridge contract cases on both.
 */

/** This module's path: the wrappers run it with `node <path> <mode> ...`. */
const FAKE_PYTHON_ENTRY = fileURLToPath(import.meta.url);

const EXIT = { ok: 0, malformed: 2, credentials: 3, verifier: 4, halt: 5, capability: 6, criteria: 22 } as const;

const VALID_THINKING = ["off", "low", "high", "max"];

const LETTERS = Array.from({ length: 20 }, (_, i) => String.fromCodePoint(65 + i));

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

function writeWrapper(path: string, args: string[]): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(
		path,
		`#!/bin/sh\nexec ${[process.execPath, FAKE_PYTHON_ENTRY, ...args].map(shellQuote).join(" ")} "$@"\n`,
	);
	chmodSync(path, 0o755);
}

/** Create a fake venv at `venvDir` (its `bin/python`), without the library installed. */
export function writeFakeVenv(venvDir: string): string {
	const python = join(venvDir, "bin", "python");
	writeWrapper(python, ["python", venvDir]);

	return python;
}

/** Put fake `uv` and `python3` provisioners into `binDir`. */
export function writeFakeProvisioners(binDir: string): void {
	writeWrapper(join(binDir, "uv"), ["uv"]);
	writeWrapper(join(binDir, "python3"), ["python", join(binDir, "base-python")]);
}

/** Where a fake venv records the installed library version (what `pip install` leaves behind). */
function installedVersionFile(venvDir: string): string {
	return join(venvDir, "lib", "llm-verifier.version");
}

/** Mark the pinned library as installed in a fake venv. */
export function installFakeLibrary(venvDir: string, version: string): void {
	mkdirSync(dirname(installedVersionFile(venvDir)), { recursive: true });
	writeFileSync(installedVersionFile(venvDir), version);
}

function exitWith(code: number, stderr = ""): never {
	if (stderr) writeFileSync(2, stderr.endsWith("\n") ? stderr : `${stderr}\n`);
	process.exit(code);
}

/** `llm-verifier==V` from an install command line. */
function requestedVersion(args: string[]): string {
	const spec = args.find((arg) => arg.startsWith("llm-verifier=="));

	if (!spec) exitWith(2, `fake installer: no llm-verifier==<version> in: ${args.join(" ")}`);

	return spec.slice("llm-verifier==".length);
}

function runUv(args: string[]): never {
	if (args[0] === "venv" && args[1]) {
		writeFakeVenv(args[1]);
		exitWith(0);
	}

	if (args[0] === "pip" && args[1] === "install") {
		const python = args[args.indexOf("--python") + 1];

		if (!python || args.indexOf("--python") < 0) exitWith(2, "fake uv: pip install needs --python");
		installFakeLibrary(dirname(dirname(python)), requestedVersion(args));
		exitWith(0);
	}

	exitWith(2, `fake uv: unsupported command: ${args.join(" ")}`);
}

function runPython(venvDir: string, args: string[]): never {
	if (args[0] === "-m" && args[1] === "venv" && args[2]) {
		writeFakeVenv(args[2]);
		exitWith(0);
	}

	if (args[0] === "-m" && args[1] === "pip" && args[2] === "install") {
		installFakeLibrary(venvDir, requestedVersion(args));
		exitWith(0);
	}

	if (args[0] === "-c" && args[1]?.includes("import llm_verifier")) {
		const file = installedVersionFile(venvDir);

		if (!existsSync(file)) exitWith(1, "ModuleNotFoundError: No module named 'llm_verifier'");
		writeFileSync(1, `${readFileSync(file, "utf8").trim()}\n`);
		exitWith(0);
	}

	if (args.length === 1 && basename(args[0]) === "runner.py") {
		if (!existsSync(installedVersionFile(venvDir))) {
			exitWith(1, "ModuleNotFoundError: No module named 'llm_verifier'");
		}

		runRunner();
	}

	exitWith(2, `fake python: unsupported invocation: ${args.join(" ")}`);
}

// ---------------------------------------------------------------------------
// The runner protocol (src/vf/verifier/runner.py) against the mock backend.
// ---------------------------------------------------------------------------

function emit(payload: JsonObject): void {
	writeFileSync(1, `${JSON.stringify(payload)}\n`);
}

function fail(kind: string, message: string, code: number, detail: JsonObject = {}): never {
	emit({ ok: false, error: { kind, message, ...detail } });
	exitWith(code, `verifier-bridge: ${kind}: ${message}`);
}

interface Criterion {
	id: string;
	name: string;
	description: string;
}

function slug(text: string): string {
	const slugged = text
		.toLowerCase()
		.replaceAll(/[^a-z0-9]+/g, "_")
		.replaceAll(/^_+|_+$/g, "");

	return slugged.slice(0, 40).replace(/_+$/, "") || "criterion";
}

/** llm_verifier.prompts.load_prompts: (ground-truth note, criteria) or a criteria failure. */
function loadPrompts(path: string) {
	if (!existsSync(path) || !statSync(path).isFile()) {
		fail("criteria", `criteria file not found: criteria '${path}' not found: not a file on disk`, EXIT.criteria, {
			path,
		});
	}

	const lines = readFileSync(path, "utf8")
		.replaceAll(/<!--[\s\S]*?-->/g, "")
		.split(/\r?\n/);

	let note = "";
	const criteria: Criterion[] = [];
	const seen = new Set<string>();
	let section: "ground_truth" | "criteria" | null = null;
	let current: { id: string; name: string } | null = null;
	let buffer: string[] = [];

	const flush = () => {
		const text = buffer.join("\n").trim();

		if (section === "ground_truth" && !note) note = text;
		else if (current) {
			criteria.push({ ...current, description: text });
			current = null;
		}

		buffer = [];
	};

	for (const line of lines) {
		if (line.startsWith("## ")) {
			flush();
			const heading = line.slice(3).trim().toLowerCase();
			section = heading.includes("ground truth") ? "ground_truth" : heading.includes("criteri") ? "criteria" : null;
		} else if (line.startsWith("### ") && section === "criteria") {
			flush();
			const heading = line.slice(4).trim();
			const anchored = /^(.*?)\s*\{#([A-Za-z0-9_-]+)\}\s*$/.exec(heading);
			const name = anchored ? anchored[1].trim() : heading;
			const base = anchored ? anchored[2].trim() : slug(heading);
			let id = base;

			for (let n = 2; seen.has(id); n++) id = `${base}_${n}`;
			seen.add(id);
			current = { id, name };
		} else if (!line.startsWith("# ")) buffer.push(line);
	}

	flush();

	if (criteria.length === 0) {
		fail("criteria", `criteria file is not valid: no criteria found in '${path}'`, EXIT.criteria, { path });
	}

	const empty = criteria.flatMap((criterion) => (criterion.description ? [] : [criterion.id]));

	if (empty.length > 0) {
		fail(
			"criteria",
			`criteria file is not valid: criteria have empty instructions: ${empty.join(", ")}`,
			EXIT.criteria,
			{
				path,
			},
		);
	}

	return { note, criteria };
}

function requireString(request: JsonObject, field: string): string {
	const value = readJsonString(request[field]);

	if (value === undefined || !value.trim()) {
		fail("malformed-request", `field "${field}" must be a non-empty string`, EXIT.malformed);
	}

	return value;
}

function requireInt(request: JsonObject, field: string, fallback: number, minimum: number): number {
	const value = request[field] === undefined ? fallback : readJsonNumber(request[field]);

	if (value === undefined || !Number.isInteger(value) || value < minimum) {
		fail("malformed-request", `field "${field}" must be an integer >= ${minimum}`, EXIT.malformed);
	}

	return value;
}

function requireAbsoluteCriteria(request: JsonObject): string {
	const path = requireString(request, "criteriaPath");

	if (!isAbsolute(path)) fail("malformed-request", 'field "criteriaPath" must be an absolute path', EXIT.malformed);

	return path;
}

function readThinking(request: JsonObject): string | null {
	if ((request.thinking ?? null) === null) return null;

	const thinking = readJsonString(request.thinking);

	if (thinking === undefined || !VALID_THINKING.includes(thinking)) {
		fail("malformed-request", `field "thinking" must be one of ${JSON.stringify(VALID_THINKING)}`, EXIT.malformed);
	}

	return thinking;
}

function readEnv(request: JsonObject) {
	const env = request.env ?? {};
	const entries = isJsonObject(env) ? Object.entries(env) : null;
	const strings = new Map<string, string>();

	for (const [key, value] of entries ?? []) {
		const text = readJsonString(value);

		if (text !== undefined) strings.set(key, text);
	}

	if (!entries || entries.length !== strings.size) {
		fail("malformed-request", 'field "env" must be an object of string -> string', EXIT.malformed);
	}

	return Object.fromEntries(strings);
}

function readMock(request: JsonObject): JsonObject | null {
	const mock = request.mockVerifier ?? null;

	if (mock !== null && !isJsonObject(mock)) {
		fail("malformed-request", 'field "mockVerifier" must be null or an object (test seam)', EXIT.malformed);
	}

	return mock;
}

function checkCredentials(mock: JsonObject | null, env: Record<string, string>): void {
	if (mock !== null) return;

	const merged = { ...process.env, ...env };

	if (merged.OPENAI_BASE_URL || merged.DEEPSEEK_API_KEY || merged.VERTEX_API_KEY) return;
	fail(
		"credentials",
		"no verifier credentials: set DEEPSEEK_API_KEY, OPENAI_BASE_URL, or VERTEX_API_KEY " +
			"(in the verifier profile env block or your environment)",
		EXIT.credentials,
	);
}

/** The mock backend's grade for one trace (runner.py build_mock_client). */
function grade(trace: string, mock: JsonObject): string {
	const good = readJsonString(mock.goodMarker) ?? "";
	const mid = readJsonString(mock.midMarker) ?? "";

	if (good && trace.includes(good)) return "A";

	if (mid && trace.includes(mid)) return "C";

	return "T";
}

/** extract_score over the mock's letter distribution: peak logprob -0.05, every other letter -8, A=20 ... T=1. */
function letterScore(letter: string, flat: boolean): number {
	if (flat) return 0.5;

	const probabilities = LETTERS.map((candidate) => Math.exp(candidate === letter ? -0.05 : -8));
	const total = probabilities.reduce((sum, p) => sum + p, 0);
	const expected = probabilities.reduce((sum, p, i) => sum + (20 - i) * p, 0) / total;

	return (expected - 1) / 19;
}

/** extract_score's text fallback when the backend exposed no logprobs: the literal letter. */
function textScore(letter: string): number {
	return (20 - LETTERS.indexOf(letter) - 1) / 19;
}

function sleepSeconds(seconds: number): void {
	if (seconds > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, seconds * 1000);
}

function usage(calls: number): JsonObject {
	return {
		calls,
		input_tokens: calls * 1200,
		cached_input_tokens: 0,
		uncached_input_tokens: calls * 1200,
		output_tokens: calls * 80,
		reasoning_tokens: 0,
		cache_hit_rate: 0,
	};
}

function runPreview(request: JsonObject): never {
	const path = readJsonString(request.criteriaPath);

	if (path === undefined || !path.trim()) {
		fail("malformed-request", 'field "criteriaPath" must be a non-empty string', EXIT.malformed);
	}

	const { note, criteria } = loadPrompts(path);
	emit({
		ok: true,
		kind: "preview",
		criteriaPath: path,
		groundTruthNote: note,
		criteria: criteria.map(({ id, name, description }) => ({ id, name, description })),
	});
	exitWith(EXIT.ok);
}

function runProbe(request: JsonObject): never {
	const model = requireString(request, "model");
	const criteriaPath = requireAbsoluteCriteria(request);
	const thinking = readThinking(request);
	const env = readEnv(request);
	const mock = readMock(request);
	loadPrompts(criteriaPath);

	if (mock === null) {
		checkCredentials(mock, env);
		fail(
			"capability",
			`verifier probe call against model ${model} failed: the fake runtime has no backend`,
			EXIT.capability,
			{
				model,
			},
		);
	}

	const flat = readJsonBoolean(mock.flatScores) === true;
	const stripped = readJsonBoolean(mock.stripLogprobs) === true;
	const goodMarker = readJsonString(mock.goodMarker) ?? "";
	const good = grade(goodMarker ? `canary marker: ${goodMarker}` : "", mock);
	const bad = grade("", mock);
	const letters = stripped ? [] : LETTERS;
	const goodScore = stripped ? textScore(flat ? "J" : good) : letterScore(good, flat);
	const badScore = stripped ? textScore(flat ? "J" : bad) : letterScore(bad, flat);
	const problems: string[] = [];

	if (letters.length === 0) {
		problems.push(
			"backend exposed no A-T score-token logprobs at the score tags (logprob-less or text-only backend; ranking would be fabricated)",
		);
	}

	if (goodScore <= badScore + 1e-9) {
		problems.push(
			`canary failed: the obviously-good trace scored ${goodScore.toFixed(4)} against ${badScore.toFixed(4)} for the obviously-bad one (good must rank higher; a flat distribution cannot pick a real winner)`,
		);
	}

	if (problems.length > 0) {
		fail(
			"capability",
			`verifier backend failed the preflight probe for model ${model}: ${problems.join("; ")}`,
			EXIT.capability,
			{
				model,
				coverageA: letters,
				coverageB: letters,
				canaryGood: goodScore,
				canaryBad: badScore,
			},
		);
	}

	emit({
		ok: true,
		kind: "probe",
		model,
		thinking,
		coverage: { scoreA: letters, scoreB: letters },
		canary: { goodScore, badScore, margin: goodScore - badScore },
		usage: usage(1),
		elapsedMs: 0,
	});
	exitWith(EXIT.ok);
}

function expectedComparisons(n: number, pivots: number): number {
	const k = Math.min(pivots, n);

	return n + k * (n - k) + (k * (k - 1)) / 2;
}

/** The score cache: an object of comparison keys, as llm-verifier persists it. */
function readCache(path: string | null): JsonObject {
	if (!path || !existsSync(path)) return {};

	try {
		return readJsonObject(parseJson(readFileSync(path, "utf8")));
	} catch {
		return {};
	}
}

function inspectCache(path: string): string | null {
	if (!existsSync(path)) return "missing";

	const size = statSync(path).size;

	if (size === 0) return "empty";

	return Object.keys(readCache(path)).length > 0 ? null : `${size} bytes but not a non-empty object`;
}

/** The pivot tournament over a deterministic ring: ring pass, top-k pivots, pivot rounds (llm_verifier.pivot_tournament). */
function tournament(rewards: number[], pivotCount: number) {
	const n = rewards.length;
	const wins = Array.from({ length: n }, () => 0);
	const counts = Array.from({ length: n }, () => 0);
	const pairs: Array<[number, number]> = [];

	const accumulate = (a: number, b: number) => {
		const p = 1 / (1 + Math.exp(-(rewards[a] - rewards[b])));
		wins[a] += p;
		wins[b] += 1 - p;
		counts[a] += 1;
		counts[b] += 1;
		pairs.push([a, b]);
	};

	const mean = (i: number) => (counts[i] ? wins[i] / counts[i] : 0);

	for (let i = 0; i < n; i++) accumulate(i, (i + 1) % n);

	const byPreference = (a: number, b: number) => mean(b) - mean(a) || a - b;

	const pivots = Array.from({ length: n }, (_, i) => i)
		.toSorted(byPreference)
		.slice(0, Math.min(pivotCount, n));

	for (let i = 0; i < n; i++) if (!pivots.includes(i)) for (const p of pivots) accumulate(i, p);

	const sortedPivots = pivots.toSorted((a, b) => a - b);

	for (let x = 0; x < sortedPivots.length; x++) {
		for (let y = x + 1; y < sortedPivots.length; y++) accumulate(sortedPivots[x], sortedPivots[y]);
	}

	return { pairs, scores: Array.from({ length: n }, (_, i) => mean(i)) };
}

function runSelect(request: JsonObject): never {
	requireString(request, "problem");
	const rawCandidates = request.candidates;

	if (!Array.isArray(rawCandidates) || rawCandidates.length === 0) {
		fail("malformed-request", 'field "candidates" must be a non-empty array', EXIT.malformed);
	}

	const candidates = rawCandidates.map((value: JsonValue, index: number) => {
		const trace = readJsonString(value);

		if (trace === undefined || !trace.trim()) {
			fail("malformed-request", `candidates[${index}] must be a non-empty string`, EXIT.malformed);
		}

		return trace;
	});

	const criteriaPath = requireAbsoluteCriteria(request);
	const model = requireString(request, "model");
	const thinking = readThinking(request);

	if ((request.onError ?? "raise") !== "raise") {
		fail("malformed-request", 'field "onError" must be "raise" (fail-closed selection)', EXIT.malformed);
	}

	const nEvaluations = requireInt(request, "nEvaluations", 4, 1);
	const pivots = requireInt(request, "pivots", 2, 1);
	requireInt(request, "seed", 0, 0);
	const cachePath = readJsonString(request.cachePath) ?? null;
	const env = readEnv(request);
	const mock = readMock(request);
	const { criteria } = loadPrompts(criteriaPath);
	checkCredentials(mock, env);

	if (mock === null) {
		fail("verifier-error", "llm_verifier.select failed: the fake runtime has no backend", EXIT.verifier);
	}

	const n = candidates.length;
	const expected = expectedComparisons(n, pivots);
	const flat = readJsonBoolean(mock.flatScores) === true || readJsonBoolean(mock.degradeForSelect) === true;
	const rewards = candidates.map((trace) => letterScore(grade(trace, mock), flat));
	const { pairs, scores } = n === 1 ? { pairs: [], scores: [1] } : tournament(rewards, pivots);
	const cache = readCache(cachePath);
	const logFile = readJsonString(mock.logFile);
	let calls = 0;

	for (const [a, b] of pairs) {
		for (const criterion of criteria) {
			for (let rep = 0; rep < nEvaluations; rep++) {
				const key = `${criterion.id}|task|${Math.min(a, b)},${Math.max(a, b)}|${rep}`;

				if (key in cache) continue;

				// Each repetition scores the pair in both slot orders.
				for (let slot = 0; slot < 2; slot++) {
					calls += 1;

					if (logFile) appendFileSync(logFile, `${JSON.stringify({ model, call: calls })}\n`);

					if (readJsonBoolean(mock.failCalls) === true) {
						fail(
							"verifier-error",
							"llm_verifier.select failed: RuntimeError: mock verifier backend failure (injected)",
							EXIT.verifier,
						);
					}

					sleepSeconds(readJsonNumber(mock.sleepSeconds) ?? 0);
				}

				cache[key] = { score_A: rewards[a], score_B: rewards[b] };
			}
		}
	}

	if (cachePath && pairs.length > 0) {
		mkdirSync(dirname(cachePath), { recursive: true });
		writeFileSync(cachePath, JSON.stringify(cache));
	}

	if (pairs.length !== expected) {
		fail(
			"comparison-count",
			`select ran ${pairs.length} comparisons, expected ${expected} (N=${n} + k(N-k) + C(k,2), pivots=${pivots}); halting without a winner`,
			EXIT.halt,
			{ nComparisons: pairs.length, expectedComparisons: expected },
		);
	}

	let cacheReport: JsonObject | null = null;

	if (cachePath) {
		const problem = inspectCache(cachePath);

		if (problem) {
			fail(
				"cache",
				`score cache ${cachePath} is ${problem} after selection; a silent cache-write failure dilutes the ring pass (upstream issue #14); halting without a winner`,
				EXIT.halt,
				{ cachePath },
			);
		}

		cacheReport = { path: cachePath, bytes: statSync(cachePath).size };
	}

	const spread = Math.max(...scores) - Math.min(...scores);

	if (spread <= 1e-6) {
		fail(
			"degenerate-scores",
			`verifier returned a flat score distribution (spread ${spread.toExponential(2)}, scores ${JSON.stringify(scores)}); the backend cannot discriminate between candidates, so no winner is selected. Traces and candidate snapshots are preserved for a verification retry.`,
			EXIT.halt,
			{ scores },
		);
	}

	const ranking = Array.from({ length: n }, (_, i) => i).toSorted((a, b) => scores[b] - scores[a] || a - b);

	emit({
		ok: true,
		kind: "select",
		model,
		thinking,
		winnerIndex: ranking[0],
		ranking,
		scores,
		criteria: criteria.map((criterion) => criterion.id),
		nComparisons: pairs.length,
		expectedComparisons: expected,
		usage: usage(calls),
		cache: cacheReport,
		elapsedMs: 0,
	});
	exitWith(EXIT.ok);
}

function runRunner(): never {
	let request: JsonValue;

	try {
		request = parseJson(readFileSync(0, "utf8"));
	} catch (error) {
		fail("malformed-request", `stdin is not one NDJSON line: ${String(error)}`, EXIT.malformed);
	}

	if (!isJsonObject(request)) fail("malformed-request", "request must be a JSON object", EXIT.malformed);

	const kind = request.kind ?? "select";

	if (kind === "preview") runPreview(request);

	if (kind === "probe") runProbe(request);

	if (kind !== "select") {
		fail(
			"malformed-request",
			`field "kind" must be "select", "preview", or "probe" (got ${JSON.stringify(kind)})`,
			EXIT.malformed,
		);
	}

	runSelect(request);
}

if (process.argv[1] === FAKE_PYTHON_ENTRY) {
	const [mode, ...rest] = process.argv.slice(2);

	if (mode === "uv") runUv(rest);

	if (mode === "python" && rest[0]) runPython(rest[0], rest.slice(1));
	exitWith(2, `fake verifier runtime: unknown mode ${mode ?? "(none)"}`);
}
