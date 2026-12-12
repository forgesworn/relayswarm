#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat >&2 <<'EOF'
Usage: scripts/qualify-live-ffmpeg-builds.sh [PROFILE] [DIAGNOSTICS]
       --in-house-sha256 SHA256 STOCK_FFMPEG IN_HOUSE_FFMPEG CHROME NEW_RESULTS_DIRECTORY [REPEATS]

Profiles: --sustained (default), --live-engine-comparison, --capped-live-engine-comparison,
          --audience-horizon (30 s), --sustained-audience-horizon (300 s),
          --audience-delay, --4k-smoke, --media-recovery, --broadcast-parent-recovery,
          --projection-baseline COMMIT
Diagnostics: --frame-drop-diagnostics for sustained or uncapped engines
             --startup-diagnostics for capped engines (includes frame-drop diagnostics)
EOF
  exit 2
}

profile=sustained
projection_baseline=
case "${1:-}" in
  --sustained|--live-engine-comparison|--capped-live-engine-comparison|--audience-horizon|--sustained-audience-horizon|--audience-delay|--4k-smoke|--media-recovery|--broadcast-parent-recovery)
    profile=${1#--}
    shift
    ;;
  --projection-baseline)
    [[ "${2:-}" =~ ^[0-9a-f]{40}$ ]] || usage
    profile=projection
    projection_baseline=$2
    shift 2
    ;;
esac
frame_drops=false
startup=false
case "${1:-}" in
  --frame-drop-diagnostics)
    [[ "$profile" == sustained || "$profile" == live-engine-comparison ]] || usage
    frame_drops=true
    shift
    ;;
  --startup-diagnostics)
    [[ "$profile" == capped-live-engine-comparison ]] || usage
    frame_drops=true
    startup=true
    shift
    ;;
esac
if [[ "${1:-}" != --in-house-sha256 || ! "${2:-}" =~ ^[0-9a-fA-F]{64}$ ]] || (( $# < 6 || $# > 7 )); then
  usage
fi
expected_in_house_sha=$(printf '%s' "$2" | tr 'A-F' 'a-f')
shift 2

capped=false
observation=30000
warm_ahead=off
runner=test/playback-qualification-browser.mjs
runner_flags=()
verdict_path=
case "$profile" in
  sustained)
    capped=true
    observation=300000
    repeats=${5:-2}
    [[ "$repeats" == [12] ]] || usage
    runner_flags=(--live-engine-comparison --sustained-live-comparison)
    receipt_paths=(live-engine-comparison.json)
    verdict_path=.summary.sustainedOutcome
    ;;
  projection)
    capped=true
    observation=300000
    repeats=${5:-2}
    [[ "$repeats" == 2 ]] || usage
    runner_flags=(--projection-baseline "$projection_baseline" --sustained-live-comparison)
    receipt_paths=(live-projection-comparison.json)
    verdict_path=.summary.sustainedOutcome
    ;;
  live-engine-comparison|capped-live-engine-comparison)
    repeats=${5:-3}
    if [[ "$profile" == capped-live-engine-comparison ]]; then
      capped=true
      [[ "$repeats" == [123] ]] || usage
    else
      [[ "$repeats" == [13] ]] || usage
    fi
    runner_flags=(--live-engine-comparison)
    receipt_paths=(live-engine-comparison.json)
    ;;
  audience-horizon|sustained-audience-horizon)
    capped=true
    runner_flags=(--live-audience-horizon)
    if [[ "$profile" == sustained-audience-horizon ]]; then
      observation=300000
      repeats=${5:-2}
      [[ "$repeats" == 2 ]] || usage
      runner_flags+=(--sustained-live-comparison)
    else
      repeats=${5:-3}
      [[ "$repeats" == [23] ]] || usage
    fi
    receipt_paths=(live-audience-horizon.json)
    verdict_path=.summary.comparison.status
    ;;
  audience-delay)
    repeats=${5:-2}
    [[ "$repeats" == 2 ]] || usage
    runner_flags=(--live-audience-delay)
    receipt_paths=(live-audience-delay.json)
    verdict_path=.summary.comparison.status
    ;;
  4k-smoke)
    observation=5000
    repeats=${5:-1}
    [[ "$repeats" == 1 ]] || usage
    warm_ahead=both
    runner_flags=(--first-read-delay-ms 1000)
    receipt_paths=(warm-ahead-on/playback-qualification.json warm-ahead-off/playback-qualification.json)
    ;;
  media-recovery|broadcast-parent-recovery)
    observation=null
    repeats=${5:-1}
    [[ "$repeats" == 1 ]] || usage
    runner="test/${profile}-browser.mjs"
    receipt_paths=("${profile}.json")
    ;;
esac
if "$capped"; then
  runner_flags+=(--equal-peer-egress)
fi
if "$startup"; then
  runner_flags+=(--startup-diagnostics)
fi
if "$frame_drops"; then
  runner_flags+=(--frame-drop-diagnostics)
fi
if [[ "$observation" != null ]]; then
  runner_flags+=(--repeats "$repeats" --observation-ms "$observation" --warm-ahead "$warm_ahead")
fi

[[ "$(uname -s)" == Linux ]] || { echo 'Run this qualification launcher on Linux.' >&2; exit 2; }
stock=$(realpath -- "$1")
in_house=$(realpath -- "$2")
chrome=$(realpath -- "$3")
results=$(realpath -m -- "$4")
for binary in "$stock" "$in_house" "$chrome"; do
  if [[ ! -f "$binary" || ! -x "$binary" ]]; then
    echo 'Both FFmpeg builds and Chrome must be executable files.' >&2
    exit 2
  fi
done
hash_binary() {
  local digest
  digest=$(sha256sum < "$1") || return
  printf '%s\n' "${digest%% *}"
}
stock_sha=$(hash_binary "$stock")
in_house_sha=$(hash_binary "$in_house")
chrome_sha=$(hash_binary "$chrome")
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
tree=$(git rev-parse 'HEAD^{tree}')
source_status=$(git status --porcelain)
if [[ -n "$source_status" ]]; then
  echo 'Use a clean source checkout for qualification.' >&2
  exit 2
fi
if [[ "$results" == "$(pwd -P)/"* ]] && ! git check-ignore -q -- "$results/"; then
  echo 'Choose a new results directory outside the checkout or under ignored artifacts/.' >&2
  exit 2
fi
projection_cores=null
if [[ "$profile" == projection ]]; then
  if ! projection_cores=$(node --input-type=module - "$commit" "$projection_baseline" <<'JS'
import { projectionCorePins, readProjectionCores } from "./test/support/live-projection-core.mjs";
const [commit, baseline] = process.argv.slice(2);
console.log(JSON.stringify(projectionCorePins(await readProjectionCores(process.cwd(), { commit, dirty: false }, baseline))));
JS
  ); then
    echo 'Projection build qualification failed before calibration.' >&2
    exit 2
  fi
fi
encoder_version() {
  local label=$1 output version
  if output=$(timeout -k 1s 5s "$2" -version); then
    version=${output%%$'\n'*}
    version=${version%$'\r'}
    if [[ -n "$version" ]]; then
      printf '%s\n' "$version"
      return
    fi
  fi
  printf 'The %s FFmpeg executable did not report its version within 5 seconds.\n' "$label" >&2
  return 2
}
stock_version=$(encoder_version stock "$stock")
in_house_version=$(encoder_version in-house "$in_house")
mkdir -p -- "$(dirname -- "$results")"
mkdir -- "$results"
jq -n --arg commit "$commit" --arg stock "$stock_sha" --arg inHouse "$expected_in_house_sha" \
  --arg chrome "$chrome_sha" --arg profile "$profile" --argjson repeats "$repeats" \
  --arg stockVersion "$stock_version" --arg inHouseVersion "$in_house_version" \
  --argjson projectionCores "$projection_cores" \
  --argjson observationMs "$observation" --argjson capped "$capped" \
  --argjson startupDiagnostics "$startup" --argjson frameDropDiagnostics "$frame_drops" \
  '{source: {commit: $commit, dirty: false}, profile: $profile, repeats: $repeats, observationMs: $observationMs,
    capped: $capped, startupDiagnostics: $startupDiagnostics, frameDropDiagnostics: $frameDropDiagnostics,
    encoders: {stock: $stockVersion, inHouse: $inHouseVersion},
    binarySha256: {stock: $stock, inHouse: $inHouse, chrome: $chrome}}
    + (if $projectionCores == null then {} else {coreBuilds: $projectionCores} end)' > "$results/inputs.json"

browser_build=
if "$capped"; then
  # The invoking user owns the receipt, including when calibration fails.
  # shellcheck disable=SC2024
  if ! sudo -n python3 -B test/support/calibrate-peer-egress.py > "$results/calibration.json" ||
     ! jq -e '.ok and .assessment.ok' "$results/calibration.json" >/dev/null; then
    printf 'Peer egress calibration failed. See %s/calibration.json\n' "$results" >&2
    exit 1
  fi
  if ! node test/support/peer-egress-browser-smoke.mjs --chrome "$chrome" > "$results/browser-smoke.json" ||
     ! browser_build=$(jq -er 'select(.ok == true and .seats.donor.browserVersion == .seats.audience.browserVersion) |
       .seats.donor.browserVersion | select(type == "string" and length > 0)' "$results/browser-smoke.json"); then
    printf 'Capped Chrome routing check failed. See %s/browser-smoke.json\n' "$results" >&2
    exit 1
  fi
fi

check_receipt() {
  local receipt=$1 digest=$2 version=$3 expected_warm=$4
  if [[ "$profile" == broadcast-parent-recovery ]]; then
    jq -se --arg commit "$commit" --arg tree "$tree" --arg digest "$digest" --arg version "$version" '
      length == 1 and (.[0] |
        .v == 1 and .kind == "relayswarm-broadcast-parent-recovery" and .ok == true and
        .stage == "finished" and .failures == [] and
        .source == {commit: $commit, tree: $tree, trackedDirty: false} and
        .encoder == {version: $version, binarySha256: $digest, producerVerified: true} and
        .scope.network == "loopback" and .scope.processAudit == "Linux /proc" and
        (.scope.browserVersion | type == "string" and test("\\S")) and
        (.scope.nodeVersion | type == "string" and test("\\S")) and
        (.scope.routerBinarySha256 | type == "string" and test("^[0-9a-f]{64}$")) and
        .scope.recoveryLimitMs == 60000 and
        .crash.parentExit.signal == "SIGKILL" and .crash.oldWorkers.worker.selectedEncoder == true and
        .after.workers.worker.selectedEncoder == true and
        (.after.killToBothDecodedMs | type == "number" and . > 0 and . <= 60000) and
        [.viewers[].name] == ["low", "high"] and all(.viewers[];
          .navigations == 1 and .pageErrors == [] and
          (.recovered | all(.start.audioBytes, .end.audioBytes; type == "number") and .end.audioBytes > .start.audioBytes and
            (.end.frames - .end.droppedFrames) - (.start.frames - .start.droppedFrames) >= 15)) and
        .teardown.browserClosed == true and .teardown.noEncoderWriter == true and
        .teardown.noGuardianDirtyMarker == true and .teardown.scratchRemoved == true)
    ' "$receipt" >/dev/null
    return
  fi
  if [[ "$profile" == media-recovery ]]; then
    jq -se --arg commit "$commit" --arg digest "$digest" --arg version "$version" '
      length == 1 and (.[0] |
        .v == 1 and .kind == "real-mse-bounded-recovery" and .ok == true and
        .failures == [] and ((has("expired") | not) or .expired == false) and
        .source == {commit: $commit, dirty: false} and
        .media.encoderBinarySha256 == $digest and .media.encoder == $version and
        (.media.sha256 | type == "string" and test("^[0-9a-f]{64}$")) and
        (.browserVersion | type == "string" and test("\\S")) and
        .scope.network == "loopback HTTP" and .scope.physicalDevices == false and
        (.journeys | type == "array") and all(.journeys[]; .ok == true) and
        [.journeys[] | [.name, .report.player.mediaRecovery.outcome]] == [
          ["vod-repaired", "recovered"], ["live-repaired", "recovered"],
          ["repeated-corruption", "failed"], ["cancel-recovery", "cancelled"], ["progress-timeout", "failed"]
        ])
    ' "$receipt" >/dev/null
    return
  fi
  jq -e --arg profile "$profile" --arg commit "$commit" --arg digest "$digest" --arg version "$version" \
    --arg verdict "$verdict_path" --argjson repeats "$repeats" --argjson observation "$observation" \
    --argjson capped "$capped" --argjson startup "$startup" --argjson drops "$frame_drops" \
    --argjson warm "$expected_warm" --argjson projectionCores "$projection_cores" '
    (if $profile == "4k-smoke" then 12
     elif $profile == "live-engine-comparison" or $profile == "capped-live-engine-comparison" then 3
     else 2 end) as $arms |
    .source == {commit: $commit, dirty: false} and
    .media.encoderBinarySha256 == $digest and .media.encoder == $version and
    (.media.sha256 | type == "string" and test("^[0-9a-f]{64}$")) and
    .plan.repeats == $repeats and .plan.observationMs == $observation and .summary.execution.ok == true and
    (.finishedAt | type == "string" and length > 0) and (.trials | length) == ($arms * $repeats) and
    .environment.platform == "linux" and .environment.browser == "headless Chromium" and
    (.environment | has("frameDropDiagnostics")) == $drops and
    (if $startup then (.startupControls | length) == $repeats and .startupAdmissionHoldMs == 3500
     else has("startupControls") | not end) and
    (if $verdict == "" then true
     else (if $verdict == ".summary.sustainedOutcome" then .summary.sustainedOutcome else .summary.comparison.status end |
       . == "pass" or . == "fail") end) and
    (if $profile == "4k-smoke" then
       .kind == "relayswarm-playback-qualification" and .v == 5 and
       .plan.profile == "loopback" and .plan.warmAhead == $warm and .plan.originMedia == "unpaced" and
       .plan.firstReadDelayMs == 1000 and
       [.plan.regimes[].id] == ["cold", "delayed-first-read", "simultaneous", "ahead-seeder"]
     elif $profile == "audience-delay" then
       .kind == "relayswarm-live-audience-delay" and .v == 2 and .plan.profile == "loopback" and
       .plan.targetLatencySeconds == {donor: 8, audience: [8, 11]} and .plan.warmAhead == false and .plan.originMedia == "unpaced"
     elif $profile == "audience-horizon" or $profile == "sustained-audience-horizon" then
       .kind == "relayswarm-live-audience-horizon" and .v == 1 and .plan.profile == "equal-peer-egress" and
       .plan.sustained == (if $profile == "sustained-audience-horizon" then true else null end) and
       .plan.targetLatencySeconds == {donor: 8, audience: 11} and .plan.arms == ["stock", "audience-6s"] and
       .plan.warmAhead == false and .plan.originMedia == "unpaced"
     elif $profile == "projection" then
       .kind == "relayswarm-live-projection-comparison" and .v == 1 and .plan.profile == "equal-peer-egress" and
       .plan.sustained == true and .plan.targetLatencySeconds == {donor: 8, audience: 11} and
       .plan.projectionPolicies == ["legacy", "size-scoped"] and .plan.coreBuilds == $projectionCores
     else
       .kind == "relayswarm-live-engine-comparison" and .v == 1 and
       .plan.profile == (if $capped then "equal-peer-egress" else "loopback" end) and
       .plan.targetLatencySeconds == {donor: 8, audience: 11} and
       (if $profile == "sustained" then .plan.sustained == true and .plan.engines == ["origin", "relayswarm"]
        else .plan.sustained == null and .plan.engines == ["origin", "relayswarm", "novage"] end)
     end)
  ' "$receipt" >/dev/null
}

run_build() {
  local label=$1 encoder=$2 digest=$3 version=$4 output="$results/$1" child_status=0 path expected_warm
  if [[ "$(hash_binary "$encoder")" != "$digest" || "$(hash_binary "$chrome")" != "$chrome_sha" ]]; then
    printf 'The %s FFmpeg or Chrome executable changed before qualification.\n' "$label" >&2
    return 1
  fi
  printf 'Running %s FFmpeg (%s)\n' "$label" "$digest" >&2
  node "$runner" --chrome "$chrome" --ffmpeg "$encoder" "${runner_flags[@]}" --resultsDir "$output" || child_status=$?
  if [[ "$(hash_binary "$encoder")" != "$digest" || "$(hash_binary "$chrome")" != "$chrome_sha" ]]; then
    printf 'The %s FFmpeg or Chrome executable changed during qualification.\n' "$label" >&2
    return 1
  fi
  if (( child_status != 0 )); then
    printf '%s FFmpeg exited %s. Results are under %s\n' "$label" "$child_status" "$output" >&2
    return 1
  fi
  for path in "${receipt_paths[@]}"; do
    expected_warm=false
    if [[ "$path" == warm-ahead-on/* ]]; then expected_warm=true; fi
    if ! check_receipt "$output/$path" "$digest" "$version" "$expected_warm"; then
      printf '%s FFmpeg did not produce a complete %s receipt at %s\n' "$label" "$profile" "$output/$path" >&2
      return 1
    fi
  done
}

status=0
run_build stock "$stock" "$stock_sha" "$stock_version" || status=1
run_build in-house "$in_house" "$expected_in_house_sha" "$in_house_version" || status=1
(( status == 0 )) || exit "$status"

receipts=()
for label in stock in-house; do
  for path in "${receipt_paths[@]}"; do
    receipts+=("$results/$label/$path")
  done
done
if [[ "$profile" == broadcast-parent-recovery ]]; then
  if ! jq -se 'length == 2 and (map(.scope | [.browserVersion, .routerBinarySha256, .nodeVersion]) | unique | length) == 1' "${receipts[@]}" >/dev/null; then
    echo 'Broadcaster recovery receipts must agree on Chrome, MediaMTX and Node.' >&2
    exit 1
  fi
elif [[ "$profile" == media-recovery ]]; then
  if ! jq -se 'length == 2 and .[0].browserVersion == .[1].browserVersion' "${receipts[@]}" >/dev/null; then
    echo 'Media recovery receipts must agree on the Chrome build.' >&2
    exit 1
  fi
elif ! jq -se --argjson capped "$capped" --argjson cases "${#receipt_paths[@]}" --arg browserBuild "$browser_build" '
  . as $receipts |
  [range(0; $cases) | $receipts[.].plan == $receipts[. + $cases].plan] | all
  and ([range(0; $cases) | $receipts[.].media.sha256 == $receipts[0].media.sha256 and
    $receipts[. + $cases].media.sha256 == $receipts[$cases].media.sha256] | all)
  and ([ $receipts[] |
    if $capped then (.trials[], .startupControls[]?) | .egress.browserVersions | (.donor, .audience)
    else .environment.browserVersion end ] as $builds |
    ($builds | length) > 0 and ($builds | all(type == "string" and length > 0)) and
    ($builds | unique | length) == 1 and (if $capped then $builds[0] == $browserBuild else true end))
' "${receipts[@]}" >/dev/null; then
  echo 'Receipts must agree on the plan, Chrome build and single encode per FFmpeg.' >&2
  exit 1
fi
if [[ "$(git rev-parse HEAD)" != "$commit" || -n "$(git status --porcelain)" ]]; then
  echo 'Source checkout changed during qualification.' >&2
  exit 1
fi

for label in stock in-house; do
  if [[ "$observation" == null ]]; then
    printf '%s FFmpeg %s verdict: pass.\n' "$label" "$profile"
  elif [[ -n "$verdict_path" ]]; then
    verdict=$(jq -r "$verdict_path" "$results/$label/${receipt_paths[0]}")
    printf '%s FFmpeg %s verdict: %s\n' "$label" "$profile" "$verdict"
    if [[ "$verdict" != pass ]]; then status=1; fi
  else
    printf '%s FFmpeg %s measurement complete.\n' "$label" "$profile"
  fi
done
printf 'Receipts are under %s\n' "$results"
exit "$status"
