#!/usr/bin/env bash
# Run node --test on the given files with the PI_SUBAGENT_*, PI_DENY_* and PI_ORCHESTRATOR_* variables unset.
cd "$(dirname "$0")/../../../.." || exit 1
exec env $(env | grep -oE '^(PI_SUBAGENT|PI_DENY|PI_ORCHESTRATOR)[A-Z_]*' | sed 's/^/-u /' | tr '\n' ' ') node --test "$@"
