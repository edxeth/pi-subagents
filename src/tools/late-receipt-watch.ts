import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { openQuestion } from "../runtime/open-question.ts";
import type { LateReceiptCheck } from "./child-question.ts";

const LATE_RECEIPT_POLL_MS = 250;

interface LateReceiptWatch {
	watch(ctx: ExtensionContext): void;
}

export function installLateReceiptWatch(pi: ExtensionAPI, check: LateReceiptCheck) {
	let timer: ReturnType<typeof setInterval> | undefined;
	let current: ExtensionContext | undefined;
	let checking = false;

	function stop() {
		clearInterval(timer);
		timer = undefined;
		current = undefined;
	}

	async function read() {
		if (checking) return;

		if (!current || !openQuestion()?.queuedAt) {
			stop();

			return;
		}

		checking = true;

		try {
			await check(current);
		} catch (error) {
			console.error(
				`pi-subagents: reading the late receipt of question ${openQuestion()?.id ?? "?"} failed: ${String(error)}`,
			);
			stop();
		} finally {
			checking = false;
		}
	}

	function watch(ctx: ExtensionContext) {
		current = ctx;

		if (timer) return;
		timer = setInterval(() => void read(), LATE_RECEIPT_POLL_MS);
		timer.unref();
	}

	pi.on("session_start", (_event, ctx) => {
		if (openQuestion()?.queuedAt) watch(ctx);
	});

	pi.on("session_shutdown", () => stop());

	return { watch } satisfies LateReceiptWatch;
}
