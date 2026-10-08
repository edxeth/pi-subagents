/**
 * The terminal error message a supervisor run's body outcome maps to.
 *
 * Extracted from supervisor/main.ts so the pure mapping is directly testable;
 * the timeout branch renders the run's configured limit (the outcome itself
 * carries the deadline that actually fired, which may be a 0 sentinel).
 */

export type BodyOutcome =
	| { kind: "exit"; code: number | null; signal: NodeJS.Signals | null; spawnError?: string }
	| { kind: "cancelled" }
	| { kind: "timeout"; timeoutMs: number };

export function outcomeErrorMessage(bodyOutcome: BodyOutcome, timeoutMs: number | undefined): string | undefined {
	if (bodyOutcome.kind === "cancelled") return "cancelled";

	if (bodyOutcome.kind === "timeout") return `body timed out after ${timeoutMs ?? 0}ms`;

	if (bodyOutcome.spawnError) return `body spawn failed: ${bodyOutcome.spawnError}`;

	if (bodyOutcome.code !== null && bodyOutcome.code !== 0) return `body exited with code ${bodyOutcome.code}`;

	if (bodyOutcome.signal) return `body killed by ${bodyOutcome.signal}`;

	return undefined;
}
