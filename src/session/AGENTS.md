# src/session/AGENTS.md

- Stored launch metadata (fields in `src/session/session-files.ts`, decoder in `src/session/launch-metadata-reader.ts`) decodes each field on its own: a malformed field is dropped, never the record; a missing spawn grant reads as the restrictive default; a malformed execution-policy field goes into `invalidPolicyFields` so resume refuses rather than widening.
- A `lineage-only` or `fork` child gets its session header before the child starts (`seedSubagentSessionFile` in `src/session/session-files.ts`): launch metadata is only appended to a session file that exists, and a header written later would be a second one.
- A side file beside a session file has its kind and form in the one table of `src/session/session-sidecars.ts`; the orphan sweep removes only names that table can produce.
