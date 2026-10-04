# Reuse Pi request callbacks for delegated cache warming

Pi stops its native warmer after a streaming-mode parent settles. Provider overlays receive headers only after Pi consumes the header callback, so replaying from an overlay cannot preserve arbitrary dynamic headers. Holding settlement changes input behavior. Changing Pi core or the collaborating extensions is outside this task's scope.

Use a reversible, session-scoped adapter around the exported `ModelRuntime.streamSimple` and `ExtensionRunner.emit` methods. The user explicitly approved this version-sensitive runtime interception. Capture the request before header processing, reuse its callbacks and the owning runner's warming-veto chain, and resolve authentication again through Pi's model registry. Keep provider registrations intact. No private instance fields or installed source files are modified.

Reuse Pi's pure cache lifetime and replay helpers from the installed `dist/core/cache-warmer.js`. Probe their contracts and the runtime interfaces instead of enumerating patch versions. Require the running runtime and loaded helper package to agree, so partial upgrades do not mix incompatible code. Load native helper files through Node's loader because Jiti's Pi AI root alias breaks subpath imports. If a required interface or contract is unavailable, disable only the supplement and warn once. Leave Pi's native warmer and settings untouched.

Pi's native streaming warmer already uses a 60-minute horizon and active-run economics, but its public methods do not accept the original request timestamp, and it stops when the parent genuinely settles. A settled parent waiting for owned async children therefore needs a separate scheduler that keeps the original request deadline. The extension therefore owns the bounded wait scheduler and economics decision, using Pi's price calculator. This is custom scheduling, not an imported native warmer instance.

The adopted economics are the approved active-run pricing assumption (continuation probability 1), not Pi's idle-chat default (15% over 30 minutes). It is a pricing assumption, not a guarantee that the parent sends another request within the cache lifetime. The parent stays genuinely settled; Pi's native warmer does not become active for it. The planner and the `cache_warming_decision` event share one constant, so the event cannot disagree with the priced decision. The 60-minute horizon and the $0.05 minimum expected savings are unchanged. A higher probability admits smaller contexts, but it still guarantees neither cache hits nor net savings.

There is no depth check. Any session that loads pi-subagents registers the same supplement, including a child that owns unfinished grandchildren. This change adds no injection and does not change agent frontmatter or launch policy. Existing launch code (`src/launch/prep.ts`) already force-loads pi-subagents into children that are granted `spawning` and have an explicit `extensions:` list that omits it, including `extensions: none`; those children therefore get the supplement. Only the actual absence of the extension removes the supplement, and Pi's native active-run warming is unaffected.

Stop supplemental replay when compatibility, ownership, context, retention or callback checks fail. Restore wrapped methods only when they still belong to this adapter. Another extension's replacement must never be overwritten during cleanup. Keep supplemental accounting separate from native warming totals, but render successful notices with Pi's actual formatter and `ThemedText` component, including native padding, theme invalidation and visibility preference. Do not create different success wording or a separate footer. Replace this adapter when Pi exposes an equivalent public request-capture and hook-dispatch interface.

## Reuse audit

| Area | Implementation |
| --- | --- |
| Provider requests and authentication | Pi's existing model registry and provider implementations |
| Dynamic headers, payload callbacks and warming vetoes | The original callbacks and existing extension runner |
| Cache lifetime, refresh delay and replay safety | Imported Pi helpers |
| Price calculation, settings defaults and environment lookup | Pi's calculator and accessors |
| Successful notice | Pi's formatter and `ThemedText`, not a lookalike |
| Wait schedule and economic decision | Custom: original-request deadline, chosen probability, work ownership and late-response handling |
| Context and lifecycle guards | Custom: settled async parent, semantic prefix comparison and cancellation |
| Outgoing retention checks | Custom: inspect encoded retention after provider/extension overrides |
| Usage persistence and late-response recovery | Custom: extension entries and an original-session ledger, outside model context |

The former custom success formatter/footer and copied environment lookup were avoidable duplication and were removed. The extension does not claim to reuse the entire native warming engine or contribute to native warming totals.
