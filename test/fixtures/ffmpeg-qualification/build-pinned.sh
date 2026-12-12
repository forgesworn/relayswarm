#!/usr/bin/env bash
set -euo pipefail

if (( $# != 1 )) || [[ "$(uname -sm)" != "Linux x86_64" ]]; then
  echo 'Usage on Linux x86_64: build-pinned.sh NEW_BUILD_DIRECTORY' >&2
  exit 2
fi

source_url=https://ffmpeg.org/releases/ffmpeg-9.1.tar.xz
source_sha=1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433
signer=FCF986EA15E6E293A5644F10B4322F04D67658D8
image=ubuntu@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391

mkdir -p -- "$(dirname -- "$1")"
mkdir -- "$1"
build=$(realpath -- "$1")
recipe=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
mkdir "$build/provenance"
provenance=$build/provenance
curl_options=(--fail --silent --show-error --location --connect-timeout 15 --max-time 90)
archive=$build/ffmpeg-source.tar.xz
download_url=
for mirror in https://deb.debian.org/debian/pool/main/f/ffmpeg/ffmpeg_9.1.orig.tar.xz \
  https://sources.buildroot.net/ffmpeg/ffmpeg-9.1.tar.xz "$source_url"; do
  if curl "${curl_options[@]}" "$mirror" -o "$archive" &&
    printf '%s  %s\n' "$source_sha" "$archive" | sha256sum --check; then
    download_url=$mirror
    break
  fi
done
if [[ -z "$download_url" ]]; then
  echo 'Could not download the pinned FFmpeg source archive.' >&2
  exit 1
fi
curl "${curl_options[@]}" --retry 2 "$source_url.asc" -o "$build/release-signature.asc"
curl "${curl_options[@]}" --retry 2 https://ffmpeg.org/ffmpeg-devel.asc -o "$build/signer.asc"
gpg --batch --no-options --dearmor -o "$build/signer.gpg" "$build/signer.asc"
gpgv --keyring "$build/signer.gpg" --status-fd 1 "$build/release-signature.asc" "$build/ffmpeg-source.tar.xz" \
  > "$provenance/release-signature-verification.txt"
awk -v signer="$signer" '
  $1 == "[GNUPG:]" && $2 == "GOODSIG" { good++ }
  $1 == "[GNUPG:]" && $2 == "VALIDSIG" && $3 == signer { valid++; timestamp = $5 }
  END {
    if (good != 1 || valid != 1 || timestamp !~ /^[0-9]+$/) exit 1
    print timestamp
  }
' "$provenance/release-signature-verification.txt" > "$build/source-date-epoch"

cat > "$provenance/ubuntu.list" <<'APT'
deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://snapshot.ubuntu.com/ubuntu/20261209T092730Z/ noble main universe
deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://snapshot.ubuntu.com/ubuntu/20261209T092730Z/ noble-updates main universe
deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://snapshot.ubuntu.com/ubuntu/20261209T092730Z/ noble-security main universe
APT

docker run --rm --platform linux/amd64 --interactive \
  --mount "type=bind,src=$build,dst=/work" \
  --mount "type=bind,src=$recipe,dst=/pins,readonly" \
  --mount type=bind,src=/etc/ssl/certs/ca-certificates.crt,dst=/etc/ssl/certs/ca-certificates.crt,readonly \
  "$image" bash -se <<'BUILD'
set -o pipefail
export DEBIAN_FRONTEND=noninteractive LC_ALL=C TZ=UTC
apt_options=(-o Dir::Etc::sourcelist=/work/provenance/ubuntu.list -o Dir::Etc::sourceparts=-
  -o Dir::Cache::archives=/work/debs -o Acquire::Retries=2 -o Acquire::https::Timeout=25)
build_packages=(gcc libc6-dev make nasm pkg-config xz-utils libx264-dev libgnutls28-dev)
mkdir /work/debs
timeout 180 apt-get "${apt_options[@]}" update -qq
(cd /var/lib/apt/lists && sha256sum ./*_InRelease) > /work/provenance/apt-indexes.sha256
timeout 240 apt-get "${apt_options[@]}" install -y --no-install-recommends --download-only "${build_packages[@]}"
(cd /work/debs && sha256sum ./*.deb) > /work/provenance/build-packages.sha256
diff -u /pins/expected-debs.sha256 /work/provenance/build-packages.sha256
timeout 120 apt-get "${apt_options[@]}" install -y --no-install-recommends --no-download "${build_packages[@]}"
dpkg-query -W -f='${binary:Package}\t${Version}\n' | sort > /work/provenance/packages.tsv
diff -u /pins/expected-packages.tsv /work/provenance/packages.tsv
export SOURCE_DATE_EPOCH
SOURCE_DATE_EPOCH=$(cat /work/source-date-epoch)
mkdir /build
tar -xJf /work/ffmpeg-source.tar.xz --strip-components=1 -C /build
cd /build
./configure --disable-autodetect --disable-doc --disable-debug --enable-gpl --enable-libx264 --enable-gnutls
make -j"$(nproc)" ffmpeg ffprobe > /work/compile.log 2>&1 || {
  tail -n 80 /work/compile.log
  exit 1
}
install -m 0555 ffmpeg ffprobe /work/
BUILD

(cd "$build" && sha256sum -c "$recipe/expected-binaries.sha256")
cp "$recipe/expected-binaries.sha256" "$provenance/SHA256SUMS"
"$build/ffmpeg" -hide_banner -version > "$provenance/ffmpeg-version.txt"
"$build/ffprobe" -hide_banner -version > "$provenance/ffprobe-version.txt"
"$build/ffmpeg" -hide_banner -encoders > "$provenance/encoders.txt"
"$build/ffmpeg" -hide_banner -muxers > "$provenance/muxers.txt"
grep -Eq '^[[:space:]]+V[^ ]+[[:space:]]+libx264[[:space:]]' "$provenance/encoders.txt"
grep -Eq '^[[:space:]]+A[^ ]+[[:space:]]+aac[[:space:]]' "$provenance/encoders.txt"
grep -Eq '^[[:space:]]+E[[:space:]]+hls[[:space:]]' "$provenance/muxers.txt"
ldd "$build/ffmpeg" > "$provenance/ffmpeg-runtime-links.txt"
if grep -q 'not found' "$provenance/ffmpeg-runtime-links.txt"; then
  cat "$provenance/ffmpeg-runtime-links.txt" >&2
  exit 1
fi
awk '/=> \// {print $3}' "$provenance/ffmpeg-runtime-links.txt" | sort -u | xargs -r sha256sum \
  > "$provenance/ffmpeg-runtime-libraries.sha256"
jq -n --arg source "$source_url" --arg downloadUrl "$download_url" --arg signer "$signer" \
  --arg image "$image" --arg archiveSha256 "$source_sha" \
  --arg buildRecipeSha256 "$(sha256sum "$0" | cut -d ' ' -f 1)" \
  --arg ffmpegSha256 "$(awk '$2 == "ffmpeg" {print $1}' "$provenance/SHA256SUMS")" \
  '{source: {url: $source, downloadUrl: $downloadUrl,
     version: "9.1", openPgpSigner: $signer, patches: [], archiveSha256: $archiveSha256},
    build: {image: $image, recipeSha256: $buildRecipeSha256,
      aptIndexesSha256: "apt-indexes.sha256", packageArchivesSha256: "build-packages.sha256"},
    ffmpegSha256: $ffmpegSha256}' > "$provenance/build.json"
cat "$provenance/build.json"
