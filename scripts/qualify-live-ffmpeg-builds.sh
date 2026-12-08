#!/usr/bin/env bash
set -euo pipefail

profile=sustained
projection_baseline=''
case "${1:-}" in
  --audience-delay|--audience-horizon)
    profile=${1#--}
    shift
    ;;
  --projection-baseline)
    if [[ ! "${2:-}" =~ ^[0-9a-f]{40}$ ]]; then
      echo 'The projection baseline must be an exact 40-character Git commit.' >&2
      exit 2
    fi
    profile=projection
    projection_baseline=$2
    shift 2
    ;;
esac
if [[ "${1:-}" != --in-house-sha256 || ! "${2:-}" =~ ^[0-9a-fA-F]{64}$ ]] || (( $# < 6 || $# > 7 )); then
  echo 'Usage: scripts/qualify-live-ffmpeg-builds.sh [--audience-delay|--audience-horizon|--projection-baseline COMMIT] --in-house-sha256 SHA256 STOCK_FFMPEG IN_HOUSE_FFMPEG CHROME NEW_RESULTS_DIRECTORY [REPEATS]' >&2
  exit 2
fi
expected_in_house_sha=$(printf '%s' "$2" | tr 'A-F' 'a-f')
shift 2

repeats=${5:-2}
if [[ "$profile" != sustained && "$repeats" != 2 ]]; then
  printf 'The %s comparison needs two pairs with reversed arm order per encoder.\n' "$profile" >&2
  exit 2
elif [[ "$repeats" != 1 && "$repeats" != 2 ]]; then
  echo 'Choose one or two sustained playback pairs per encoder.' >&2
  exit 2
fi

[[ "$(uname -s)" == Linux ]] || { echo 'Run this qualification launcher on Linux.' >&2; exit 2; }
stock=$(realpath -- "$1")
in_house=$(realpath -- "$2")
chrome=$(realpath -- "$3")
results=$(realpath -m -- "$4")
if [[ ! -f "$stock" || ! -x "$stock" || ! -f "$in_house" || ! -x "$in_house" || ! -f "$chrome" || ! -x "$chrome" ]]; then
  echo 'Both FFmpeg builds and Chrome must be executable files.' >&2
  exit 2
fi
hash_binary() {
  local digest
  digest=$(sha256sum < "$1") || return
  printf '%s\n' "${digest%% *}"
}
stock_sha=$(hash_binary "$stock")
in_house_sha=$(hash_binary "$in_house")
if [[ "$in_house_sha" != "$expected_in_house_sha" ]]; then
  echo 'The in-house FFmpeg executable does not match the SHA-256 supplied from its build record.' >&2
  exit 2
fi
if [[ "$stock_sha" == "$in_house_sha" ]]; then
  echo 'Supply distinct stock and in-house FFmpeg binaries.' >&2
  exit 2
fi

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
commit=$(git rev-parse HEAD)
source_status=$(git status --porcelain)
if [[ -n "$source_status" ]]; then
  echo 'Use a clean source checkout for qualification.' >&2
  exit 2
fi
if [[ "$profile" == projection ]] && ! git cat-file -e "$projection_baseline:src/browser/relayswarm-core.wasm"; then
  echo 'The pinned projection baseline must be present in this checkout and include the browser WASM.' >&2
  exit 2
fi
if [[ "$results" == "$(pwd -P)/"* ]] && ! git check-ignore -q -- "$results/"; then
  echo 'Choose a new results directory outside the checkout or under ignored artifacts/.' >&2
  exit 2
fi
mkdir -p -- "$(dirname -- "$results")"
mkdir -- "$results"

case "$profile" in
  audience-delay)
    comparison=(--live-audience-delay --observation-ms 30000)
    receipt_name=live-audience-delay.json
    verdict_path=.summary.comparison.status
    ;;
  audience-horizon)
    comparison=(--live-audience-horizon --sustained-live-comparison --equal-peer-egress --observation-ms 300000)
    receipt_name=live-audience-horizon.json
    verdict_path=.summary.comparison.status
    ;;
  projection)
    comparison=(--projection-baseline "$projection_baseline" --sustained-live-comparison --equal-peer-egress --observation-ms 300000)
    receipt_name=live-projection-comparison.json
    verdict_path=.summary.sustainedOutcome
    ;;
  sustained)
    comparison=(--live-engine-comparison --sustained-live-comparison --equal-peer-egress --observation-ms 300000)
    receipt_name=live-engine-comparison.json
    verdict_path=.summary.sustainedOutcome
    ;;
esac
if [[ "$profile" != audience-delay ]]; then
  # Open the receipt as the invoking user.
  # shellcheck disable=SC2024
  sudo -n python3 -B test/support/calibrate-peer-egress.py > "$results/calibration.json"
  jq -e '.ok and .assessment.ok' "$results/calibration.json" >/dev/null
  node test/support/peer-egress-browser-smoke.mjs --chrome "$chrome" > "$results/browser-smoke.json"
  jq -e '.ok' "$results/browser-smoke.json" >/dev/null
fi

run_build() {
  local label=$1 encoder=$2 digest=$3
  local output="$results/$label" child_status=0 actual_sha
  printf 'Running %s FFmpeg (%s)\n' "$label" "$digest" >&2
  node test/playback-qualification-browser.mjs --chrome "$chrome" --ffmpeg "$encoder" \
    "${comparison[@]}" --repeats "$repeats" --warm-ahead off --resultsDir "$output" || child_status=$?
  actual_sha=$(hash_binary "$encoder") || actual_sha=''
  if [[ "$actual_sha" != "$digest" ]]; then
    printf '%s FFmpeg changed or became unreadable during qualification.\n' "$label" >&2
    return 1
  fi
  if (( child_status != 0 )) || ! jq -e --arg profile "$profile" --arg commit "$commit" --arg digest "$digest" \
      --arg baseline "$projection_baseline" --argjson repeats "$repeats" '
    .source == {commit: $commit, dirty: false} and .media.encoderBinarySha256 == $digest and
    .plan.repeats == $repeats and .summary.execution.ok == true and
    (if $profile == "audience-delay" then
       .kind == "relayswarm-live-audience-delay" and .v == 2 and .plan.profile == "loopback" and .plan.observationMs == 30000 and
       .plan.targetLatencySeconds == {donor: 8, audience: [8, 11]} and
       (.summary.comparison.status == "pass" or .summary.comparison.status == "fail")
     elif $profile == "audience-horizon" then
       .kind == "relayswarm-live-audience-horizon" and .v == 1 and .plan.sustained == true and
       .plan.profile == "equal-peer-egress" and .plan.observationMs == 300000 and
       .plan.targetLatencySeconds == {donor: 8, audience: 11} and .plan.arms == ["stock", "audience-6s"] and
       (.summary.comparison.status == "pass" or .summary.comparison.status == "fail")
     elif $profile == "projection" then
       .kind == "relayswarm-live-projection-comparison" and .v == 1 and .plan.sustained == true and
       .plan.profile == "equal-peer-egress" and .plan.observationMs == 300000 and
       .plan.projectionPolicies == ["legacy", "size-scoped"] and .plan.coreBuilds.legacy.commit == $baseline and
       .plan.coreBuilds."size-scoped".commit == $commit and
       (.summary.sustainedOutcome == "pass" or .summary.sustainedOutcome == "fail")
     else
       .kind == "relayswarm-live-engine-comparison" and .plan.sustained == true and .plan.profile == "equal-peer-egress" and
       .plan.observationMs == 300000 and (.summary.sustainedOutcome == "pass" or .summary.sustainedOutcome == "fail")
     end)
  ' "$output/$receipt_name" >/dev/null; then
    printf '%s FFmpeg did not produce a complete %s receipt. Results are under %s\n' "$label" "$profile" "$output" >&2
    return 1
  fi
}

status=0
run_build stock "$stock" "$stock_sha" || status=1
run_build in-house "$in_house" "$expected_in_house_sha" || status=1
(( status == 0 )) || exit "$status"

receipts=("$results"/{stock,in-house}/"$receipt_name")
if ! jq -se --arg profile "$profile" '
  (if $profile == "audience-delay" then [ .[].environment.browserVersion ]
   else [ .[].trials[].egress.browserVersions | .donor, .audience ] end) as $builds |
  ($builds | length) > 0 and ($builds | all(type == "string" and length > 0)) and ($builds | unique | length) == 1
' "${receipts[@]}" >/dev/null; then
  echo 'Both FFmpeg runs must use the same Chrome build.' >&2
  exit 1
fi
if [[ "$profile" == projection ]] && ! jq -se 'map(.plan.coreBuilds) | unique | length == 1' "${receipts[@]}" >/dev/null; then
  echo 'Both FFmpeg runs must use the same pair of WASM builds.' >&2
  exit 1
fi

for label in stock in-house; do
  verdict=$(jq -r "$verdict_path" "$results/$label/$receipt_name")
  printf '%s FFmpeg %s verdict: %s\n' "$label" "$profile" "$verdict"
  if [[ "$verdict" != pass ]]; then status=1; fi
done
printf 'Receipts are under %s\n' "$results"
exit "$status"
