/**
 * Types of the live-test-herdr-app.mjs exports that TypeScript tests import (src/session/test/live-test-guard.test.ts). The module's
 * comments document every export; add a declaration here when a test imports another one.
 */

export interface LiveRunContext {
	tmpRoot: string;
	configDir: string;
	sessionDir: string;
	model: string;
}

export interface RootPiOptions {
	cwd?: string;
	piBin?: string;
	env?: Record<string, string>;
	args?: string[];
	print?: string;
}

export function rootPiCommand(ctx: LiveRunContext, options?: RootPiOptions): string;
export function footerOf(screen: string): string;
