export const JOB_ID = /^j-[0-9a-f]{1,16}$/;

export const INVOCATION_BYTES = 16;

export const INVOCATION = new RegExp(`^[0-9a-f]{${INVOCATION_BYTES * 2}}$`);
