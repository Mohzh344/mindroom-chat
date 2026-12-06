#!/usr/bin/env bash
# Build a universal macOS 13+ Swift executable; arguments are output, source, and optional swiftc flags.
set -euo pipefail
set +x
cd "$(dirname "${BASH_SOURCE[0]}")/.."
out=$1 src=$2
shift 2

xcrun_bin=$(command -v xcrun)
if [[ "$xcrun_bin" == /nix/store/* && -x /usr/bin/xcrun ]]; then xcrun_bin=/usr/bin/xcrun; fi
env_clean=()
if [[ "${DEVELOPER_DIR:-}" == /nix/store/* ]]; then env_clean+=(-u DEVELOPER_DIR); fi
if [[ "${SDKROOT:-}" == /nix/store/* ]]; then env_clean+=(-u SDKROOT); fi
xcode() { env ${env_clean[@]+"${env_clean[@]}"} "$xcrun_bin" --sdk macosx "$@"; }
sdk=$(xcode --show-sdk-path)
[[ -n "$sdk" ]] || { echo 'Empty macOS SDK path' >&2; exit 1; }

scratch=$(umask 077; mktemp -d "${TMPDIR:-/tmp}/mindroom-swift-helper-build.XXXXXX")
trap 'rm -rf "$scratch"' EXIT
for arch in arm64 x86_64; do
  xcode swiftc -O -sdk "$sdk" -framework AppKit -framework CoreGraphics "$@" \
    -target "$arch-apple-macosx13.0" "$src" -o "$scratch/$arch"
done
mkdir -p "$(dirname "$out")"
lipo -create "$scratch/arm64" "$scratch/x86_64" -output "$out"
chmod 755 "$out"
