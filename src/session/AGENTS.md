# src/session/AGENTS.md

- Stored launch metadata (`src/session/launch-metadata-reader.ts`) decodes each field on its own: a malformed field is dropped, never the record; a missing spawn grant reads as the restrictive default; a malformed execution-policy field goes into `invalidPolicyFields` so resume refuses rather than widening.
- A `lineage-only` child gets its session header before the child starts (`src/session/session-files.ts`), or the parent's metadata fallback writes a header the child then duplicates.
