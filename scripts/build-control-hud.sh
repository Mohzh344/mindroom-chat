#!/usr/bin/env bash
# Build the universal macOS desktop control HUD.
set -euo pipefail
set +x
cd "$(dirname "${BASH_SOURCE[0]}")/.."

out=build/electron/mindroom-control-hud
bash scripts/build-macos-swift-helper.sh "$out" electron/native/control_hud.swift \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker electron/native/control-hud-Info.plist
codesign --force --sign - "$out"
