import { EventEmitter } from "node:events";
import { untilChildSpawns } from "../timeout-wrap-up.ts";
import { assert, describe, it } from "../../../test/support/index.ts";

function timersHoldingTheLoop() {
	return process.getActiveResourcesInfo().filter((resource) => resource === "Timeout").length;
}

void describe("timeout wrap-up start", () => {
	void it("keeps the parent process alive until a hosted child reports its start, then lets go", async () => {
		const hostedChild = new EventEmitter();
		const before = timersHoldingTheLoop();
		const started = untilChildSpawns(hostedChild);

		assert.equal(timersHoldingTheLoop(), before + 1, "a pi -p parent would exit here with nothing holding it");
		hostedChild.emit("spawn");
		await started;
		assert.equal(timersHoldingTheLoop(), before);
	});
});
