import { execFileSync } from "node:child_process";
import { assert, describe, it } from "../support/index.ts";
import { exitStatusVar, isFishShell, shellEscape } from "../support/project.ts";

void describe("mux.ts", async () => {
	void it("quotes any text so that a shell reads it back unchanged as one word", () => {
		for (const text of ["hello", "it's", "", 'echo "hello $world" && rm -rf /', "back\\slash `id`\n* ~"]) {
			const read = execFileSync("/bin/sh", ["-c", "printf '%s|' " + shellEscape(text)], { encoding: "utf8" });

			assert.equal(read, text + "|");
		}
	});

	void describe("environment helpers", async () => {
		void it("detects fish shell and the correct exit status variable", async () => {
			process.env.SHELL = "/usr/bin/fish";
			assert.equal(isFishShell(), true);
			assert.equal(exitStatusVar(), "$status");

			process.env.SHELL = "/bin/zsh";
			assert.equal(isFishShell(), false);
			assert.equal(exitStatusVar(), "$?");
		});
	});
});
