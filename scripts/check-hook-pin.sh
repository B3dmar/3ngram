#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
#
# The Claude Code plugin's pin check. plugins/3ngram/hook-release.json names
# the 3ngram-hook release /3ngram:setup installs: one tag and the sha256 of
# each of its four archives. This fails when that tag is not the newest
# published `3ngram-hook-v*` release, or when a pinned digest differs from the
# sha256 of that release's archive, downloaded here and hashed. The release's
# own checksums.txt is never read.
#
# Usage:
#   scripts/check-hook-pin.sh            # check (CI: .github/workflows/hook-pin.yml)
#   scripts/check-hook-pin.sh --update   # rewrite the pin from the newest release
#
# Needs gh (signed in, or GH_TOKEN), jq and sha256sum or shasum.
set -euo pipefail

REPO="B3dmar/3ngram"
PIN="plugins/3ngram/hook-release.json"
PLATFORMS=(darwin-amd64 darwin-arm64 linux-amd64 linux-arm64)

cd "$(git rev-parse --show-toplevel)"

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

newest=$(gh release list -R "$REPO" --limit 200 --exclude-drafts --exclude-pre-releases \
  --json tagName --jq '.[].tagName' |
  grep -E '^3ngram-hook-v[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | tail -n 1)
[[ -n "$newest" ]] || { echo "no published 3ngram-hook-v* release found in $REPO" >&2; exit 1; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
gh release download "$newest" -R "$REPO" -D "$work" -p '3ngram-hook-*.tar.gz'

# actual <platform>: the sha256 of the downloaded archive (bash 3.2 has no
# associative arrays, so each digest is kept in a file beside its archive).
for platform in "${PLATFORMS[@]}"; do
  archive="$work/3ngram-hook-$platform.tar.gz"
  [[ -f "$archive" ]] || { echo "$newest has no archive for $platform" >&2; exit 1; }
  sha256 "$archive" >"$work/$platform.sha256"
done
actual() { cat "$work/$1.sha256"; }

if [[ "${1:-}" == "--update" ]]; then
  {
    printf '{\n  "tag": "%s",\n  "archives": {\n' "$newest"
    for i in "${!PLATFORMS[@]}"; do
      platform=${PLATFORMS[$i]}
      sep=","
      [[ $i -eq $((${#PLATFORMS[@]} - 1)) ]] && sep=""
      printf '    "%s": "%s"%s\n' "$platform" "$(actual "$platform")" "$sep"
    done
    printf '  }\n}\n'
  } >"$PIN"
  echo "wrote $PIN for $newest"
  exit 0
fi

failed=0
pinned=$(jq -r '.tag' "$PIN")
if [[ "$pinned" != "$newest" ]]; then
  echo "$PIN pins $pinned, but the newest hook release is $newest." >&2
  echo "  Run scripts/check-hook-pin.sh --update and commit the result." >&2
  failed=1
fi
keys=$(jq -r '.archives | keys | join(" ")' "$PIN")
if [[ "$keys" != "${PLATFORMS[*]}" ]]; then
  echo "$PIN must pin exactly ${PLATFORMS[*]}; it pins: $keys" >&2
  failed=1
fi
if [[ "$pinned" == "$newest" ]]; then
  for platform in "${PLATFORMS[@]}"; do
    want=$(jq -r --arg p "$platform" '.archives[$p] // ""' "$PIN")
    if [[ "$want" != "$(actual "$platform")" ]]; then
      echo "$PIN: $platform digest $want differs from the release archive ($(actual "$platform"))." >&2
      failed=1
    fi
  done
fi
[[ $failed -eq 0 ]] && echo "hook pin ok: $newest, four digests match"
exit "$failed"
