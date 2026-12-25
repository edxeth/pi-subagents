import { chmodSync, mkdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	it,
	readFileSync,
	rmSync,
} from "../../../../test/support/index.ts";
import { writeEnvCapsule } from "../env-capsule.ts";

const CAPSULE_FOLDER_PREFIX = "pi-subagent-env-";

const PAST_CAPSULE_LIFETIME_MS = 61 * 60 * 1000;

function useCapsuleRoot() {
	const root = createTestDir();
	process.env.PI_SUBAGENT_ENV_CAPSULE_DIR = root;

	return root;
}

function writeSampleCapsule() {
	return writeEnvCapsule({
		command: "/bin/echo",
		args: ["hi"],
		parentEnv: { PARENT_VAR: "p" },
		overrides: { PI_SUBAGENT_NAME: "child" },
		paneIdentityKeys: ["TERM"],
	});
}

function capsuleDirOf(capsulePath: string) {
	return capsulePath.slice(0, capsulePath.lastIndexOf("/"));
}

void describe("env capsule storage", () => {
	afterEach(() => {
		delete process.env.PI_SUBAGENT_ENV_CAPSULE_DIR;
	});

	void it("writes a 0600 capsule inside a 0700 private temp dir", () => {
		const root = useCapsuleRoot();

		const capsulePath = writeSampleCapsule();

		assert.ok(capsulePath.startsWith(join(root, CAPSULE_FOLDER_PREFIX)));
		assert.equal(statSync(capsuleDirOf(capsulePath)).mode & 0o777, 0o700);
		assert.equal(statSync(capsulePath).mode & 0o777, 0o600);

		const capsule = JSON.parse(readFileSync(capsulePath, "utf8"));
		assert.equal(capsule.command, "/bin/echo");
		assert.deepEqual(capsule.args, ["hi"]);
		assert.deepEqual(capsule.parentEnv, { PARENT_VAR: "p" });
		assert.deepEqual(capsule.overrides, { PI_SUBAGENT_NAME: "child" });
		assert.deepEqual(capsule.paneIdentityKeys, ["TERM"]);

		rmSync(capsuleDirOf(capsulePath), { recursive: true, force: true });
	});

	void it("sweeps stale capsule dirs but keeps fresh ones and ignores unrelated dirs", () => {
		const root = useCapsuleRoot();
		const stale = join(root, `${CAPSULE_FOLDER_PREFIX}stale`);
		const fresh = join(root, `${CAPSULE_FOLDER_PREFIX}fresh`);
		const unrelated = join(root, "unrelated-dir");

		for (const dir of [stale, fresh, unrelated]) {
			mkdirSync(dir);
			writeFileSync(join(dir, "capsule.json"), "{}");
		}

		const oldTime = new Date(Date.now() - PAST_CAPSULE_LIFETIME_MS);
		utimesSync(stale, oldTime, oldTime);
		const freshTime = new Date(Date.now() - 1_000);
		utimesSync(fresh, freshTime, freshTime);

		writeSampleCapsule();

		assert.equal(statSync(stale, { throwIfNoEntry: false }), undefined);
		assert.equal(statSync(fresh, { throwIfNoEntry: false }) !== undefined, true);
		assert.equal(statSync(unrelated, { throwIfNoEntry: false }) !== undefined, true);
		rmSync(root, { recursive: true, force: true });
	});

	void it("still writes its capsule when the tmp root cannot be listed for the sweep", () => {
		const root = useCapsuleRoot();
		chmodSync(root, 0o300);

		try {
			assert.equal(statSync(writeSampleCapsule()).isFile(), true);
		} finally {
			chmodSync(root, 0o700);
		}
	});

	void it("leaves stale non-directory entries that merely share the prefix alone", () => {
		const root = useCapsuleRoot();
		const decoy = join(root, `${CAPSULE_FOLDER_PREFIX}not-a-dir`);
		writeFileSync(decoy, "x");
		const oldTime = new Date(Date.now() - PAST_CAPSULE_LIFETIME_MS);
		utimesSync(decoy, oldTime, oldTime);

		writeSampleCapsule();

		assert.equal(statSync(decoy, { throwIfNoEntry: false }) !== undefined, true);
		rmSync(root, { recursive: true, force: true });
	});
});
