interface CodedError extends Error {
	code: string;
}

export function hasErrorCode(error: unknown, ...codes: string[]): error is CodedError {
	return error instanceof Error && "code" in error && codes.includes(String(error.code));
}
