#!/usr/bin/env bash
# Runs the per-ticket pi -p live scripts for one model, one after another.
# Usage: run-scripts-chain.sh <model-ref> <family-dir>
cd "$(dirname "$0")/../../../.."
V=.scratch/subagent-comms/validation/matrix-final
ref=$1
fam=$2
run() {
	name=$1
	shift
	$V/run-live.sh "$V/pi-scripts/$fam/$name" "$ref" "test:e2e-live-$name" "$@"
}
run parent-message on cutoff off
run child-message harness-on harness-off sync-on sync-off
run observe-child
run transcript-export
run question on off
run wait-answer reply deadline sigterm off
run tree-message grandchild:on siblings:on grandchild:off siblings:off
run observe-descendant on off
run background-parent on off nested
run stuck-alert
echo "scripts chain done for $ref"
