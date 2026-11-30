#!/usr/bin/env bash
# Build the Electron Mac app unsigned for PRs/local checks, or Developer ID signed, notarized,
# stapled and verified (fail-closed) for releases.
set -euo pipefail
# Signing and notarization credentials must never appear in shell traces.
set +x

die() { echo "$*" >&2; exit 1; }

scratch=""
helper_scratch=""
cleanup() {
  if [[ -n "$scratch" ]]; then rm -rf "$scratch"; fi
  if [[ -n "$helper_scratch" ]]; then rm -rf "$helper_scratch"; fi
}
trap cleanup EXIT

require_files() {
  local f
  for f in "$@"; do
    [[ -s "$f" ]] || die "Missing or empty artifact: $f"
  done
}

verify_codesign_identity() {
  local target="$1" require_runtime="$2" expected_id="${3:-}" details
  codesign --verify --deep --strict "$target"
  details=$(codesign -dv --verbose=4 "$target" 2>&1)
  grep -Eq '^Authority=Developer ID Application:.*\(DNA6966LGZ\)$' <<<"$details" \
    || die "$target is not signed with a Developer ID Application authority for team DNA6966LGZ"
  grep -qx 'TeamIdentifier=DNA6966LGZ' <<<"$details" \
    || die "$target does not have TeamIdentifier=DNA6966LGZ"
  if [[ "$require_runtime" -eq 1 ]] &&
    [[ "$(sed -n 's/.* flags=\([^ ]*\).*/\1/p' <<<"$details")" != *runtime* ]]; then
    die "$target is not signed with the hardened runtime"
  fi
  if [[ -n "$expected_id" ]] && ! grep -Fqx "Identifier=$expected_id" <<<"$details"; then
    die "$target does not have Identifier=$expected_id"
  fi
}

desktop_helper_app="build/electron/MindRoom Desktop Helper.app"

fetch_desktop_helper() {
  node scripts/fetch-desktop-helper.mjs --out "$desktop_helper_app"
}

build_swift_helper() {
  local helper_out="$1" helper_src="$2"
  shift 2
  local arm64_bin x64_bin sdk xcrun_bin
  xcrun_bin=$(command -v xcrun)
  if [[ "$xcrun_bin" == /nix/store/* && -x /usr/bin/xcrun ]]; then
    xcrun_bin="/usr/bin/xcrun"
  fi
  local env_clean=()
  if [[ "${DEVELOPER_DIR:-}" == /nix/store/* ]]; then env_clean+=(-u DEVELOPER_DIR); fi
  if [[ "${SDKROOT:-}" == /nix/store/* ]]; then env_clean+=(-u SDKROOT); fi
  sdk=$(env ${env_clean[@]+"${env_clean[@]}"} "$xcrun_bin" --sdk macosx --show-sdk-path)
  [[ -n "$sdk" ]] || die "xcrun --sdk macosx --show-sdk-path returned an empty SDK path"
  local flags=(-O -sdk "$sdk" -framework AppKit -framework CoreGraphics "$@")
  helper_scratch=$(umask 077; mktemp -d "${TMPDIR:-/tmp}/mindroom-helper-build.XXXXXX")
  arm64_bin="$helper_scratch/helper-arm64"
  x64_bin="$helper_scratch/helper-x64"
  env ${env_clean[@]+"${env_clean[@]}"} "$xcrun_bin" --sdk macosx swiftc "${flags[@]}" -target arm64-apple-macosx13.0 "$helper_src" -o "$arm64_bin"
  env ${env_clean[@]+"${env_clean[@]}"} "$xcrun_bin" --sdk macosx swiftc "${flags[@]}" -target x86_64-apple-macosx13.0 "$helper_src" -o "$x64_bin"
  mkdir -p "$(dirname "$helper_out")"
  lipo -create "$arm64_bin" "$x64_bin" -output "$helper_out"
  chmod 755 "$helper_out"
  rm -rf "$helper_scratch"
  helper_scratch=""
}

build_swift_helpers() {
  build_swift_helper build/electron/mindroom-screenshot-helper electron/native/helper.swift \
    -framework ScreenCaptureKit -framework ImageIO -framework UniformTypeIdentifiers
  build_swift_helper build/electron/mindroom-update-hud electron/native/update_hud.swift \
    -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker electron/native/update-hud-Info.plist
}

verify_universal() {
  local target="$1" archs
  require_files "$target"
  archs=$(lipo -archs "$target")
  [[ " $archs " == *" arm64 "* && " $archs " == *" x86_64 "* ]] \
    || die "$target is not universal (arm64 + x86_64): $archs"
}

verify_signed_artifacts() {
  local dmg="$1" arm64_zip="$2" x64_zip="$3" pair arch zip unpack_dir app helper desktop_helper addon update_hud
  require_files "$dmg" "$arm64_zip" "$x64_zip"

  verify_codesign_identity "$dmg" 0
  xcrun stapler validate "$dmg"
  spctl --assess --type open --context context:primary-signature "$dmg"

  scratch=$(umask 077; mktemp -d "${TMPDIR:-/tmp}/mindroom-desktop-verify.XXXXXX")
  for pair in "arm64:$arm64_zip" "x64:$x64_zip"; do
    arch="${pair%%:*}"
    zip="${pair#*:}"
    unpack_dir="$scratch/$arch"
    mkdir -p "$unpack_dir"
    ditto -x -k "$zip" "$unpack_dir"
    app="$unpack_dir/MindRoom Chat.app"
    [[ -d "$app" ]] || die "Unpacked $arch ZIP does not contain MindRoom Chat.app: $zip"
    helper="$app/Contents/Resources/mindroom-screenshot-helper"
    [[ -s "$helper" ]] || die "Unpacked $arch app is missing screenshot helper: $helper"
    addon="$app/Contents/Resources/mindroom-trackpad-swipe.node"
    update_hud="$app/Contents/Resources/mindroom-update-hud"
    verify_universal "$addon"
    verify_universal "$update_hud"
    verify_codesign_identity "$app" 1
    verify_codesign_identity "$helper" 1
    verify_codesign_identity "$update_hud" 1 "chat.mindroom.update-hud"
    verify_codesign_identity "$addon" 0
    desktop_helper="$app/Contents/Helpers/MindRoom Desktop Helper.app"
    if [[ "$arch" == "arm64" ]]; then
      [[ -d "$desktop_helper" ]] || die "Unpacked arm64 app is missing desktop helper: $desktop_helper"
      verify_codesign_identity "$desktop_helper" 1 "chat.mindroom.desktophelper"
    elif [[ -e "$desktop_helper" || -L "$desktop_helper" ]]; then
      die "Unpacked x64 app must not contain arm64 desktop helper: $desktop_helper"
    fi
    xcrun stapler validate "$app"
    spctl --assess --type execute "$app"
  done
}

mode="unsigned"
if [[ $# -eq 0 ]]; then
  mode="unsigned"
elif [[ $# -eq 1 && "$1" == "--sign" ]]; then
  mode="sign"
elif [[ $# -eq 4 && "$1" == "--verify-only" ]]; then
  verify_signed_artifacts "$2" "$3" "$4"
  exit 0
else
  echo "usage: $0 [--sign | --verify-only <dmg> <arm64-zip> <x64-zip>]" >&2
  exit 2
fi

cd "$(dirname "${BASH_SOURCE[0]}")/.."
out_dir="build/desktop-dist"
dmg_path="$out_dir/MindRoom-Chat.dmg"
arm64_zip="$out_dir/MindRoom-Chat-arm64-mac.zip"
x64_zip="$out_dir/MindRoom-Chat-x64-mac.zip"
expected_outputs=(
  "$dmg_path" "$arm64_zip" "$x64_zip"
  "${arm64_zip}.blockmap" "${x64_zip}.blockmap"
)

if [[ "$mode" == "unsigned" ]]; then
  rm -rf "$out_dir"
  MINDROOM_SKIP_TRACKPAD_ADDON_BUILD=1 npm run build:desktop
  build_swift_helpers
  bash scripts/build-trackpad-swipe-addon.sh
  if [[ -n "${MINDROOM_DESKTOP_HELPER_APP:-}" ]]; then
    fetch_desktop_helper
  else
    rm -rf "$desktop_helper_app"
  fi
  CSC_IDENTITY_AUTO_DISCOVERY=false MINDROOM_DESKTOP_SIGN=0 \
    npx electron-builder --mac --config electron/builder.config.cjs --publish never
  require_files "${expected_outputs[@]}"
  echo "Unsigned desktop artifacts: $out_dir"
  exit 0
fi

for name in CODESIGN_IDENTITY APPLE_ID APPLE_APP_SPECIFIC_PASSWORD APPLE_TEAM_ID MARKETING_VERSION; do
  [[ -n "${!name:-}" ]] || die "Missing required signing environment variable: $name"
done
[[ "$APPLE_TEAM_ID" == "DNA6966LGZ" && "$CODESIGN_IDENTITY" == "Developer ID Application: "*" (DNA6966LGZ)" ]] \
  || die "Signing requires a Developer ID Application identity for team DNA6966LGZ."
[[ "$MARKETING_VERSION" =~ ^[0-9]{4}\.([1-9]|1[0-2])\.(0|[1-9][0-9]*)$ ]] \
  || die "Invalid MARKETING_VERSION '$MARKETING_VERSION': expected YYYY.M.N without leading 'v'."
if [[ -n "${MINDROOM_DESKTOP_HELPER_APP:-}" ]]; then
  die "MINDROOM_DESKTOP_HELPER_APP is not allowed with --sign; pin the release in scripts/desktop-helper-pin.json."
fi

# Keep notary credentials out of the web/esbuild environment; pass them only to
# electron-builder and xcrun notarytool.
notary_apple_id=$APPLE_ID
notary_password=$APPLE_APP_SPECIFIC_PASSWORD
unset APPLE_ID APPLE_APP_SPECIFIC_PASSWORD

rm -rf "$out_dir"
MINDROOM_SKIP_TRACKPAD_ADDON_BUILD=1 npm run build:desktop
build_swift_helpers
bash scripts/build-trackpad-swipe-addon.sh
fetch_desktop_helper
[[ -d "$desktop_helper_app" ]] || die "Fetched desktop helper bundle is missing: $desktop_helper_app"
verify_codesign_identity "$desktop_helper_app" 1 "chat.mindroom.desktophelper"

# electron-builder 26.18.0 rejects CSC_NAME values that begin with
# "Developer ID Application:", so pass the identity suffix after that prefix.
csc_name="${CODESIGN_IDENTITY#Developer ID Application: }"

APPLE_ID="$notary_apple_id" \
APPLE_APP_SPECIFIC_PASSWORD="$notary_password" \
APPLE_TEAM_ID="$APPLE_TEAM_ID" \
MINDROOM_DESKTOP_SIGN=1 \
CSC_NAME="$csc_name" \
  npx electron-builder --mac --config electron/builder.config.cjs --publish never

require_files "${expected_outputs[@]}"

codesign --force --sign "$CODESIGN_IDENTITY" --timestamp "$dmg_path"
xcrun notarytool submit "$dmg_path" \
  --apple-id "$notary_apple_id" \
  --password "$notary_password" \
  --team-id "$APPLE_TEAM_ID" \
  --wait
xcrun stapler staple "$dmg_path"

verify_signed_artifacts "$dmg_path" "$arm64_zip" "$x64_zip"

latest_yml="$out_dir/latest-mac.yml"
node scripts/desktop-latest-yml.mjs \
  --version "$MARKETING_VERSION" \
  --repo "${GITHUB_REPOSITORY:-mindroom-ai/mindroom-chat}" \
  --arm64 "$arm64_zip" \
  --x64 "$x64_zip" \
  --out "$latest_yml"
require_files "$latest_yml"
echo "Signed, notarized, and verified desktop release artifacts: $out_dir"
