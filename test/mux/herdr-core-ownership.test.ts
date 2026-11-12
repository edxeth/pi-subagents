import { hostname } from "node:os";
import { HOSTED_BACKGROUND_LABEL, HOSTED_OWNER_LABEL, hostedOwnerLabels } from "../../src/mux/herdr-core.ts";
import { isHostedOwnerGone, type ProcessSignalProbe } from "../../src/mux/herdr-core-cleanup.ts";
import { assert, describe, it } from "../support/index.ts";

// Contract: README "Background children": a hosted terminal names the Pi process that collects its output, and a
// cleanup removes it only once that process is gone for certain.

/** A process probe whose signal-0 check fails with `code`, or succeeds without one; it records the pids it probes. */
function probe(code?: string): ProcessSignalProbe & { probed: number[] } {
	const probed: number[] = [];

	return {
		probed,
		kill(pid: number, signal?: string | number) {
			assert.equal(signal, 0, "only the signal-0 existence check");
			probed.push(pid);

			if (code) throw Object.assign(new Error(`kill ${code}`), { code });

			return true;
		},
	};
}

void describe("hosted terminal ownership", () => {
	void it("labels a hosted terminal as one, owned by this process on this host", () => {
		assert.deepEqual(hostedOwnerLabels(), {
			[HOSTED_BACKGROUND_LABEL]: "1",
			[HOSTED_OWNER_LABEL]: `${process.pid}@${hostname()}`,
		});
	});

	void it("counts an owner gone only when no process of this host holds its pid", () => {
		const gone = probe("ESRCH");

		assert.equal(isHostedOwnerGone("4242@box", gone, "box"), true);
		assert.deepEqual(gone.probed, [4242]);
	});

	for (const [name, code] of [
		["the owner or a later process holds the pid", undefined],
		["a process this user may not signal holds the pid", "EPERM"],
		["the check fails another way", "EINVAL"],
	] as const) {
		void it(`keeps the terminal when ${name}`, () => {
			assert.equal(isHostedOwnerGone("4242@box", probe(code), "box"), false);
		});
	}

	for (const owner of [
		undefined,
		"",
		"4242",
		"4242@",
		"@box",
		"0@box",
		"-1@box",
		"pid@box",
		"4242@other",
		"4242@box\n",
		"4242@box\r\n",
		"4242@b\nox",
		" 4242@box",
	]) {
		void it(`never judges an owner label it cannot read as this host's: ${JSON.stringify(owner)}`, () => {
			const gone = probe("ESRCH");

			assert.equal(isHostedOwnerGone(owner, gone, "box"), false);
			assert.deepEqual(gone.probed, [], "no process is probed");
		});
	}
});
