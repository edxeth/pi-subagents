# src/vf/AGENTS.md

- The run-record reader schemas in `src/vf/run/manifest-schema.ts` stay open (no `additionalProperties: false`), so a read-modify-write keeps fields that another writer version stored.
- `src/vf/supervisor/verified-main.ts` writes an attempt's launch intent before its spawn and its PID right after, so a replacement supervisor adopts or keeps the attempt and never re-spawns or removes it.
