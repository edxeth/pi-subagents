import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { getCacheRoot, VERIFIER_CACHE_FOLDER } from "../../cache-paths.ts";
import { findOnPath } from "../../mux/runtime-probe.ts";
import { parseJson } from "../../session/session-json.ts";

export const LLM_VERIFIER_VERSION = "0.2.0";

export const RUNNER_SCRIPT_PATH = fileURLToPath(new URL("./runner.py", import.meta.url));

export class VerifierRuntimeError extends Error {
	readonly repairSteps: string[];

	constructor(message: string, repairSteps: string[]) {
		super(message);
		this.name = "VerifierRuntimeError";
		this.repairSteps = repairSteps;
	}
}

const MARKER_SCHEMA = Type.Object({ version: Type.String(), provisioner: Type.String() });

const VERIFIER_VENV_ENV = "PI_SUBAGENT_LLM_VERIFIER_VENV";

const INSTALL_TIMEOUT_MS = 300_000;

const PROBE_TIMEOUT_MS = 30_000;

function verifierVenvRoot() {
	return process.env[VERIFIER_VENV_ENV]?.trim() || join(getCacheRoot(), VERIFIER_CACHE_FOLDER);
}

function venvPython(root: string) {
	return join(root, "venv", "bin", "python");
}

function runCaptured(command: string, args: string[], timeout = INSTALL_TIMEOUT_MS) {
	return spawnSync(command, args, { encoding: "utf8", timeout });
}

function tail(text: string | undefined) {
	if (!text) return "";

	return text.trim().split(/\r?\n/).slice(-6).join("\n");
}

function installationFault(python: string) {
	const probe = runCaptured(python, ["-c", "import llm_verifier; print(llm_verifier.__version__)"], PROBE_TIMEOUT_MS);

	if (probe.status !== 0) return tail(probe.stderr || probe.stdout);
	const version = probe.stdout.trim();

	return version === LLM_VERIFIER_VERSION
		? undefined
		: `installed llm-verifier ${version} != pinned ${LLM_VERIFIER_VERSION}`;
}

function hasCurrentMarker(root: string) {
	try {
		const marker = parseJson(readFileSync(join(root, "marker.json"), "utf8"));

		return Value.Check(MARKER_SCHEMA, marker) && marker.version === LLM_VERIFIER_VERSION;
	} catch {
		return false;
	}
}

function installWithUv(root: string, uv: string) {
	const venvDir = join(root, "venv");
	const create = runCaptured(uv, ["venv", venvDir]);

	if (create.status !== 0) {
		throw new VerifierRuntimeError(`uv venv failed to create the verifier venv:\n${tail(create.stderr)}`, [
			`Retry manually: ${uv} venv ${venvDir}`,
			`Then: ${uv} pip install --python ${venvPython(root)} llm-verifier==${LLM_VERIFIER_VERSION}`,
			`Or set ${VERIFIER_VENV_ENV} to a pre-provisioned venv root.`,
		]);
	}

	const python = venvPython(root);

	const install = runCaptured(uv, ["pip", "install", "--python", python, `llm-verifier==${LLM_VERIFIER_VERSION}`]);

	if (install.status !== 0) {
		throw new VerifierRuntimeError(
			`uv pip install llm-verifier==${LLM_VERIFIER_VERSION} failed (network, index, or disk). Installer output:\n${tail(install.stderr || install.stdout)}`,
			[
				`Retry manually: ${uv} pip install --python ${python} llm-verifier==${LLM_VERIFIER_VERSION}`,
				`Check network access to pypi.org, or set ${VERIFIER_VENV_ENV} to a pre-provisioned venv root.`,
			],
		);
	}

	return "uv";
}

function installWithPythonVenv(root: string, python3: string) {
	const venvDir = join(root, "venv");
	const create = runCaptured(python3, ["-m", "venv", venvDir]);

	if (create.status !== 0) {
		throw new VerifierRuntimeError(`python3 -m venv failed to create the verifier venv:\n${tail(create.stderr)}`, [
			`Install the venv module (e.g. Debian/Ubuntu: apt install python3-venv) or install uv.`,
			`Retry manually: ${python3} -m venv ${venvDir}`,
		]);
	}

	const python = venvPython(root);

	const pip = runCaptured(python, [
		"-m",
		"pip",
		"install",
		"--no-input",
		"--quiet",
		`llm-verifier==${LLM_VERIFIER_VERSION}`,
	]);

	if (pip.status !== 0) {
		throw new VerifierRuntimeError(
			`pip install llm-verifier==${LLM_VERIFIER_VERSION} failed (network, index, or disk). Installer output:\n${tail(pip.stderr || pip.stdout)}`,
			[
				`Retry manually: ${python} -m pip install llm-verifier==${LLM_VERIFIER_VERSION}`,
				`Check network access to pypi.org, or set ${VERIFIER_VENV_ENV} to a pre-provisioned venv root.`,
			],
		);
	}

	return "python3-venv";
}

export function ensureVerifierRuntime() {
	if (process.platform === "win32") {
		throw new VerifierRuntimeError("Verified fan-out supports Linux and macOS only.", [
			"Run from a Linux or macOS host.",
		]);
	}

	const root = verifierVenvRoot();
	const python = venvPython(root);
	const lockPath = join(root, "install.lock");
	mkdirSync(root, { recursive: true });

	while (!hasReusableRuntime(root)) {
		if (tryCreateLock(lockPath)) {
			provisionVerifierRuntime(root, lockPath);

			return python;
		}

		if (!waitForMarker(root)) {
			throw new VerifierRuntimeError(
				`Another process is provisioning the verifier venv at ${root} and did not finish in time.`,
				[`Delete ${lockPath} if no install is actually running, then retry the launch.`],
			);
		}
	}

	return python;
}

function hasReusableRuntime(root: string) {
	const python = venvPython(root);

	if (!hasCurrentMarker(root) || !existsSync(python)) return false;

	if (installationFault(python) === undefined) return true;
	rmSync(join(root, "venv"), { recursive: true, force: true });

	return false;
}

function provisionVerifierRuntime(root: string, lockPath: string) {
	try {
		rmSync(join(root, "venv"), { recursive: true, force: true });
		const uv = findOnPath("uv");
		const provisioner = uv ? installWithUv(root, uv) : installWithPythonVenv(root, findOnPath("python3") ?? "python3");
		const python = venvPython(root);
		const fault = installationFault(python);

		if (fault !== undefined) {
			throw new VerifierRuntimeError(`The verifier venv was created but the library failed validation: ${fault}`, [
				`Reinstall manually: ${python} -m pip install --force-reinstall llm-verifier==${LLM_VERIFIER_VERSION}`,
				`Or set ${VERIFIER_VENV_ENV} to a pre-provisioned venv root.`,
			]);
		}

		const marker = { version: LLM_VERIFIER_VERSION, provisioner, createdAt: new Date().toISOString() };

		writeFileSync(join(root, "marker.json"), `${JSON.stringify(marker, null, "\t")}\n`);
	} finally {
		rmSync(lockPath, { force: true });
	}
}

function tryCreateLock(lockPath: string) {
	try {
		const fd = openSync(lockPath, "wx");
		writeSync(fd, `${process.pid}\n`);
		closeSync(fd);

		return true;
	} catch {
		return false;
	}
}

function waitForMarker(root: string) {
	const deadline = Date.now() + INSTALL_TIMEOUT_MS;

	while (Date.now() < deadline) {
		if (hasCurrentMarker(root) && existsSync(venvPython(root))) return true;
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
	}

	return hasCurrentMarker(root);
}
