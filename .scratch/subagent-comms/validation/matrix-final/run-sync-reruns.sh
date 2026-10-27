#!/usr/bin/env bash
# Reruns the scripts whose sync-wait scenarios now set PI_SUBAGENT_DISABLE_DURABLE_TURN=1.
# Usage: run-sync-reruns.sh <model-ref> <family-dir>
cd "$(dirname "$0")/../../../.."
V=.scratch/subagent-comms/validation/matrix-final
$V/run-live.sh "$V/pi-scripts/$2/child-message/rerun-sync" "$1" test:e2e-live-child-message sync-on sync-off
$V/run-live.sh "$V/pi-scripts/$2/question/rerun-sync" "$1" test:e2e-live-question on off
