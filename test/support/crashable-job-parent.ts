import { spawn } from "node:child_process";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { eventually } from "./job-waits.ts";
import { killGroupAtCleanup } from "./started-processes.ts";

export const CRASHED_PARENT = join(import.meta.dirname, "background-jobs-crashed-parent.ts");

export async function crashableParent(t: TestContext, command: string, args: string[]) {
	const parent = spawn(command, args, { stdio: ["ignore", "pipe", "inherit"] });
	const parentExit = new Promise<void>((resolve) => parent.once("exit", () => resolve()));
	let output = "";

	const pid = await new Promise<number>((resolve, reject) => {
		t.after(() => {
			parent.kill("SIGKILL");
		});
		parent.once("error", reject);
		parent.once("exit", () => reject(new Error(`the fixture ended before it started its job: ${output}`)));
		parent.stdout.setEncoding("utf8");
		parent.stdout.on("data", (chunk: string) => {
			output += chunk;
			const job = /^job (\d+) \S+\n/m.exec(output);

			if (job) resolve(Number(job[1]));
		});
	});

	killGroupAtCleanup(pid);
	const bystander = Number(/^bystander (\d+)$/m.exec(output)?.[1]);

	killGroupAtCleanup(bystander);
	const [, recordPath = ""] = /^job \d+ (\S+)/m.exec(output) ?? [];

	return {
		pid,
		bystander,
		recordPath,
		reportsLeftovers: () => eventually(() => output.includes("ended processes\n"), "the report of the leftovers"),
		crash: async () => {
			parent.kill("SIGKILL");
			await parentExit;
		},
	};
}
