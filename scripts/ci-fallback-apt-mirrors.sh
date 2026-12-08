#!/usr/bin/env bash
# Remove Azure and regional AWS runner mirrors only when this list already offers
# an official Ubuntu archive/security alternative. Never edit APT source settings.
set -euo pipefail

if [[ "$#" != 1 ]]; then
  echo "usage: ci-fallback-apt-mirrors.sh MIRROR_LIST" >&2
  exit 64
fi
mirror_list="$1"
[[ "$mirror_list" == /* ]] || mirror_list="$PWD/$mirror_list"
if [[ ! -f "$mirror_list" || -L "$mirror_list" || ! -r "$mirror_list" ]]; then
  echo "ffmpeg mirror fallback unchanged reason=no-regular-readable-list" >&2
  exit 0
fi

runner_mirror='^https?://(azure|[a-z]{2}-[a-z]+-[0-9]+\.ec2)\.archive\.ubuntu\.com(:80|:443)?/ubuntu/?$'
official='^https?://(archive|security)\.ubuntu\.com(:80|:443)?/ubuntu/?$'
lines=() endings=() urls=()
runner_count=0
has_alternative=false
while true; do
  if IFS= read -r line; then
    ending=$'\n'
  else
    ending=''
    [[ -n "$line" ]] || break
  fi
  IFS=$' \t\r' read -r url _ <<< "$line"
  lines+=("$line") endings+=("$ending") urls+=("$url")
  if [[ "$url" =~ $runner_mirror ]]; then
    runner_count=$((runner_count + 1))
  elif [[ "$url" =~ $official ]]; then
    has_alternative=true
  fi
done < "$mirror_list"
if [[ "$runner_count" == 0 || "$has_alternative" != true ]]; then
  echo "ffmpeg mirror fallback unchanged runner_entries=${runner_count} official_alternative=${has_alternative}" >&2
  exit 0
fi

temporary=$(mktemp "${mirror_list}.fallback.XXXXXX")
trap 'rm -f -- "$temporary"' EXIT
# Preserve permissions/ownership and all bytes of the remaining lines, including
# their priority metadata, CRLFs and any final line without a newline.
cp -p "$mirror_list" "$temporary"
{
  for ((i = 0; i < ${#lines[@]}; i++)); do
    [[ "${urls[i]}" =~ $runner_mirror ]] || printf '%s%s' "${lines[i]}" "${endings[i]}"
  done
} > "$temporary"
mv -f "$temporary" "$mirror_list"
echo "ffmpeg mirror fallback changed removed_runner_entries=${runner_count}" >&2
