import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { assert, envWithoutSubagentIdentity, it } from "../../../../test/support/index.ts";

void it("a waiting limit does not keep a pi -p process alive", () => {
	const clock = fileURLToPath(new URL("../limit-clock.ts", import.meta.url));

	const script = `
		const { SYSTEM_LIMIT_CLOCK } = await import(${JSON.stringify(clock)});
		SYSTEM_LIMIT_CLOCK.arm(() => {}, 3_600_000);
	`;

	const ended = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
		env: envWithoutSubagentIdentity(),
		encoding: "utf8",
		timeout: 20_000,
	});

	assert.equal(ended.signal, null, "it ended by itself");
	assert.equal(ended.status, 0, ended.stderr);
});
