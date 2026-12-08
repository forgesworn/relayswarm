#!/usr/bin/env bash
set -euo pipefail

if (( $# < 4 || $# > 5 )); then
  echo 'Usage: scripts/qualify-live-ffmpeg-builds.sh STOCK_FFMPEG IN_HOUSE_FFMPEG CHROME NEW_RESULTS_DIRECTORY [REPEATS]' >&2
  exit 2
fi

repeats=${5:-2}
if [[ "$repeats" != 1 && "$repeats" != 2 ]]; then
  echo 'Choose one or two sustained playback pairs per encoder.' >&2
  exit 2
fi

stock=$(realpath -- "$1")
in_house=$(realpath -- "$2")
chrome=$(realpath -- "$3")
results=$(realpath -m -- "$4")
if [[ ! -f "$stock" || ! -x "$stock" || ! -f "$in_house" || ! -x "$in_house" || ! -f "$chrome" || ! -x "$chrome" ]]; then
  echo 'Both FFmpeg builds and Chrome must be executable files.' >&2
  exit 2
fi
[[ "$(uname -s)" == Linux ]] || { echo 'Calibrated live playback requires Linux.' >&2; exit 2; }

hash_binary() {
  local digest
  digest=$(sha256sum < "$1") || return
  printf '%s\n' "${digest%% *}"
}
stock_sha=$(hash_binary "$stock")
in_house_sha=$(hash_binary "$in_house")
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
if [[ "$results" == "$(pwd -P)/"* ]] && ! git check-ignore -q -- "$results/"; then
  echo 'Choose a new results directory outside the checkout or under ignored artifacts/.' >&2
  exit 2
fi
mkdir -p -- "$(dirname -- "$results")"
mkdir -- "$results"

# Open the receipt as the invoking user.
# shellcheck disable=SC2024
sudo -n python3 -B test/support/calibrate-peer-egress.py > "$results/calibration.json"
jq -e '.ok and .assessment.ok' "$results/calibration.json" >/dev/null
node test/support/peer-egress-browser-smoke.mjs --chrome "$chrome" > "$results/browser-smoke.json"
jq -e '.ok' "$results/browser-smoke.json" >/dev/null

run_build() {
  local label=$1 encoder=$2 digest=$3
  local output="$results/$label" child_status=0 actual_sha
  printf 'Running %s FFmpeg (%s)\n' "$label" "$digest" >&2
  node test/playback-qualification-browser.mjs --chrome "$chrome" --ffmpeg "$encoder" \
    --live-engine-comparison --sustained-live-comparison --equal-peer-egress \
    --repeats "$repeats" --observation-ms 300000 --warm-ahead off --resultsDir "$output" || child_status=$?
  actual_sha=$(hash_binary "$encoder") || actual_sha=''
  if [[ "$actual_sha" != "$digest" ]]; then
    printf '%s FFmpeg changed or became unreadable during qualification.\n' "$label" >&2
    return 1
  fi
  if (( child_status != 0 )) || ! jq -e --arg commit "$commit" --arg digest "$digest" --argjson repeats "$repeats" '
    .kind == "relayswarm-live-engine-comparison" and .source == {commit: $commit, dirty: false} and
    .media.encoderBinarySha256 == $digest and
    .plan.sustained == true and .plan.profile == "equal-peer-egress" and .plan.repeats == $repeats and
    .summary.execution.ok == true and .summary.sustainedOutcome == "pass"
  ' "$output/live-engine-comparison.json" >/dev/null; then
    printf '%s FFmpeg did not pass sustained qualification. Results are under %s\n' "$label" "$output" >&2
    return 1
  fi
}

status=0
run_build stock "$stock" "$stock_sha" || status=1
run_build in-house "$in_house" "$in_house_sha" || status=1
(( status == 0 )) || exit "$status"

if ! jq -se '
  [ .[].trials[].egress.browserVersions | .donor, .audience ] as $builds |
  ($builds | length) > 0 and ($builds | all(type == "string" and length > 0)) and ($builds | unique | length) == 1
' "$results"/{stock,in-house}/live-engine-comparison.json >/dev/null; then
  echo 'Both FFmpeg runs must use the same Chrome build.' >&2
  exit 1
fi
printf 'Both FFmpeg builds passed sustained qualification. Receipts are under %s\n' "$results"
