#!/usr/bin/env bash
# Runs the Herdr group one script at a time (they share the Herdr window lock).
cd "$(dirname "$0")/../../../.."
V=.scratch/subagent-comms/validation/matrix-final
export EXTRA_ENV="PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1"
for s in comms-matrix question wait-answer stuck-alert escape-result parent-message child-message observe-child transcript-export; do
	for m in zai/glm-5.3:max:zai-glm anthropic/claude-opus-5-5:high:anthropic-claude; do
		ref=${m%:*}
		fam=${m##*:}
		$V/run-live.sh "$V/herdr/$fam/$s" "$ref" "test:live-herdr-$s"
	done
done
echo "herdr chain done"
