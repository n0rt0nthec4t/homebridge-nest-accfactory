#!/bin/bash
# Nest Accfactory Sign-in - build and release packaging
# Part of homebridge-nest-accfactory
#
# Responsibilities:
# - Validate helper versions, release notes and signing requirements
# - Compile universal macOS command and Catalyst reflection worker binaries
# - Sign both executables and optionally submit the worker and disk image to Apple
# - Verify the mounted disk image before exporting artifacts and checksums
#
# Offline checks use fabricated input and never open Google authentication.
# Code version 2026.12.13

set -euo pipefail

# Define source, output and signing configuration
directory=$(cd -- "$(dirname -- "$0")" && pwd)
output='/private/tmp/Nest Accfactory Sign-in CLI Build'
changelog="$directory/CHANGELOG.md"
version=''
tag=''
mode=build
identity="${MAC_SIGNING_IDENTITY:--}"
keychain="${MAC_SIGNING_KEYCHAIN:-$HOME/Library/Keychains/login.keychain-db}"
profile="${MAC_NOTARY_PROFILE:-}"
notary_keychain="${MAC_NOTARY_KEYCHAIN:-}"

# Parse build options before accessing signing credentials or compiling source.
while [[ $# -gt 0 ]]; do
  case "$1" in
    --check)
      mode=check
      shift
      ;;
    --metadata)
      mode=metadata
      shift
      ;;
    --unsigned)
      mode=unsigned
      shift
      ;;
    --out|--version|--changelog|--identity|--keychain|--notary-profile|--notary-keychain|--tag)
      if [[ $# -lt 2 || -z "$2" ]]; then
        printf 'Missing value for %s\n' "$1" >&2
        exit 64
      fi

      case "$1" in
        --out) output="$2" ;;
        --version) version="$2" ;;
        --changelog) changelog="$2" ;;
        --identity) identity="$2" ;;
        --keychain) keychain="$2" ;;
        --notary-profile) profile="$2" ;;
        --notary-keychain) notary_keychain="$2" ;;
        --tag) tag="$2" ;;
      esac
      shift 2
      ;;
    *)
      printf 'Unknown build option: %s\n' "$1" >&2
      exit 64
      ;;
  esac
done

# Resolve the current helper version from its own changelog. Explicit versions
# select an existing section; tags must name that same version. Numeric SemVer
# prerelease components cannot have leading zeroes.
if [[ -z "$version" ]]; then
  version=$(awk '/^## \[[0-9]/ { sub(/^## \[/, ""); sub(/\].*$/, ""); sub(/\r$/, ""); print; exit }' "$changelog")
fi
version="${version%$'\r'}"
semver='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-([0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*))?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$'
if [[ ! "$version" =~ $semver ]]; then
  printf 'Invalid helper semantic version\n' >&2
  exit 1
fi
core="${version%%+*}"
prerelease=false
if [[ "$core" == *-* ]]; then
  prerelease=true
  IFS=. read -r -a parts <<< "${core#*-}"
  for part in "${parts[@]}"; do
    if [[ "$part" =~ ^[0-9]+$ && "$part" != 0 && "$part" == 0* ]]; then
      printf 'Invalid numeric prerelease identifier\n' >&2; exit 1
    fi
  done
fi
expected_tag="mac-sign-in-v$version"
if [[ -n "$tag" && "$tag" != "$expected_tag" ]]; then
  printf 'Helper tag must match the changelog version\n' >&2
  exit 1
fi
notes=$(awk -v version="$version" '
  { sub(/\r$/, "") }
  /^## / {
    if (active) exit
    prefix="## [" version "]"
    if ($0 == prefix || (index($0, prefix " - ") == 1 && substr($0, length(prefix)+4) ~ /^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]$/)) {
      active=1; found=1; next
    }
  }
  active && /^\[[^]]+\]: / { exit }
  active { print }
  END { if (!found) exit 2 }
' "$changelog") || { printf 'Missing helper changelog section\n' >&2; exit 1; }
if ! printf '%s\n' "$notes" | grep -Eq '^[-*] [^[:space:]]'; then
  printf 'Helper release notes must contain an entry\n' >&2; exit 1
fi

# Keep temporary products outside the checkout so iCloud/Finder metadata cannot
# modify signed bundles. Only exported artifacts belong in the release directory.
staging=$(mktemp -d "${TMPDIR:-/private/tmp}/nest-native-build.XXXXXX")
mounted=''

# Unmount before removing temporary files. If the volume remains busy, retain
# staging and report the failure rather than deleting through a mounted path.
cleanup() {
  if [[ -n "$mounted" ]]; then
    hdiutil detach "$mounted" -quiet || return 1
  fi
  rm -rf -- "$staging"
}
trap cleanup EXIT

# Serialize notes as structured data so quotes and newlines survive publication.
metadata="$staging/metadata.json"
/usr/bin/plutil -create xml1 "$metadata"
/usr/bin/plutil -insert version -string "$version" "$metadata"
/usr/bin/plutil -insert tag -string "$expected_tag" "$metadata"
/usr/bin/plutil -insert prerelease -bool "$prerelease" "$metadata"
/usr/bin/plutil -insert notes -string "$notes" "$metadata"
/usr/bin/plutil -insert architectures -json '["arm64","x86_64"]' "$metadata"
/usr/bin/plutil -insert minimumMacOS -string '14.0' "$metadata"
/usr/bin/plutil -convert json "$metadata"
if [[ "$mode" == metadata ]]; then
  cat "$metadata"
  printf '\n'
  exit 0
fi

if [[ "$mode" == check ]]; then
  "$directory/test/run.sh"
  "$directory/test/build.sh"
  exit 0
fi

# Tags cannot silently fall back to local signatures, skip notarization or produce
# unsigned artifacts. Metadata validation remains independent of signing access.
if [[ -n "$tag" && ( "$mode" != build || "$identity" != 'Developer ID Application: '* || -z "$profile" ) ]]; then
  printf 'Release tags require Developer ID signing and a notarization profile\n' >&2; exit 1
fi
if [[ -n "$profile" && ( "$identity" != 'Developer ID Application: '* || "$mode" != build ) ]]; then
  printf 'Notarization requires a Developer ID build\n' >&2; exit 1
fi
mkdir -p "$output"
output=$(cd -- "$output" && pwd)
log="$output/build.log"
bundle="$staging/Nest Accfactory Sign-in"
mkdir -p "$bundle/Worker" "$bundle/Resources"

# Build the reflection worker as Catalyst, but never enter UIKit's application
# lifecycle. The .app is only a signed resource/framework container for a child
# executable; Launch Services is not used to run it.
xcrun xcodebuild -project "$directory/NestSignIn.xcodeproj" -scheme SignIn \
  -configuration Release -destination 'generic/platform=macOS,variant=Mac Catalyst' \
  -derivedDataPath "$staging/DerivedData" "CONFIGURATION_BUILD_DIR=$staging/Products" \
  "MARKETING_VERSION=${core%%-*}" CURRENT_PROJECT_VERSION=1 \
  "ARCHS=arm64 x86_64" ONLY_ACTIVE_ARCH=NO CODE_SIGNING_ALLOWED=NO build > "$log" 2>&1 || {
  grep -E 'error:|provisioning profile' "$log" | head -n 12 >&2 || true
  printf 'Build failed. Local log: %s\n' "$log" >&2; exit 1
}
worker="$bundle/Worker/SignIn.app"
ditto "$staging/Products/SignIn.app" "$worker"
# Validate both slices; a host-only Xcode product must never become a universal release.
for architecture in arm64 x86_64; do
  lipo "$worker/Contents/MacOS/SignIn" -verify_arch "$architecture"
  xcrun vtool -arch "$architecture" -show-build "$worker/Contents/MacOS/SignIn" > "$staging/worker-platform.txt"
  grep -q 'platform MACCATALYST' "$staging/worker-platform.txt"
done
cp "$directory/app-context.json" "$bundle/Resources/"
cp "$directory/README.md" "$bundle/README.md"
cp "$changelog" "$bundle/CHANGELOG.md"

# Embed the command's identity and agent flag before signing. AuthenticationServices
# can use AppKit without registering a Dock interface or starting an app scene.
cat > "$staging/CommandInfo.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>io.github.n0rt0nthec4t.nestaccfactory.signin.command</string>
<key>CFBundleShortVersionString</key><string>$version</string>
<key>LSUIElement</key><true/>
</dict></plist>
PLIST
sdk=$(xcrun --sdk macosx --show-sdk-path)
# Compile each command slice against the same deployment target, then merge
# before signing. macOS selects the native slice; Apple Silicon needs no Rosetta.
for architecture in arm64 x86_64; do
  xcrun swiftc -parse-as-library -swift-version 5 -D CLI_HOST -target "$architecture-apple-macos14.0" \
    -sdk "$sdk" -module-cache-path "$staging/ModuleCache" \
    "$directory/Command.swift" "$directory/Enrollment.swift" "$directory/RuntimeProxy.swift" \
    -lz -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$staging/CommandInfo.plist" \
    -o "$staging/command-$architecture"
done
lipo -create "$staging/command-arm64" "$staging/command-x86_64" -output "$bundle/nest-sign-in"
for architecture in arm64 x86_64; do
  lipo "$bundle/nest-sign-in" -verify_arch "$architecture"
  xcrun vtool -arch "$architecture" -show-build "$bundle/nest-sign-in" > "$staging/command-platform.txt"
  grep -q 'platform MACOS' "$staging/command-platform.txt"
done
if [[ "$mode" == unsigned ]]; then
  mkdir -p "$output/unsigned"
  rm -rf -- "$output/unsigned/Nest Accfactory Sign-in"
  ditto "$bundle" "$output/unsigned/Nest Accfactory Sign-in"
  printf 'Compiled unsigned command and worker: %s/unsigned/Nest Accfactory Sign-in\n' "$output"
  exit 0
fi

# Only generated files are stripped of Finder/iCloud attributes. Sign each
# executable explicitly: only the JavaScriptCore worker needs managed JIT.
xattr -cr "$bundle"
sign_args=(--force --sign "$identity" --options runtime)
if [[ "$identity" != - ]]; then
  sign_args+=(--keychain "$keychain" --timestamp)
fi
codesign "${sign_args[@]}" --entitlements "$directory/entitlements.plist" "$worker"
codesign "${sign_args[@]}" "$bundle/nest-sign-in"
codesign --verify --all-architectures --strict "$worker"
codesign --verify --all-architectures --strict "$bundle/nest-sign-in"
SIGN_IN_DELIVERY="$bundle" "$directory/test/command.sh"

name="Nest-Accfactory-Sign-In-$version-macOS-universal"
archive="$staging/$name.dmg"

# Apple accepts a ZIP for submission but the ticket attaches to the app inside.
notarize() {
  local submission="$1" target="$2" result="$3"
  local -a notary_args
  notary_args=(--keychain-profile "$profile")
  if [[ -n "$notary_keychain" ]]; then
    notary_args+=(--keychain "$notary_keychain")
  fi
  (umask 077; xcrun notarytool submit "$submission" "${notary_args[@]}" \
    --wait --timeout 20m --output-format json > "$result")
  [[ $(plutil -extract status raw -o - "$result") == Accepted ]] || {
    printf 'Notarization was not accepted. Inspect the local result file.\n' >&2; exit 1
  }
  xcrun stapler staple "$target"
  xcrun stapler validate "$target"
}

if [[ -n "$profile" ]]; then
  # The worker is launched directly. Staple it before sealing the read-only image.
  ditto -c -k --keepParent "$worker" "$staging/worker.zip"
  notarize "$staging/worker.zip" "$worker" "$output/$name.worker.notarization.json"
fi

# A disk image carries a stapled ticket for the distribution, including the raw
# command, which cannot carry its own ticket. Users run the command from this
# read-only volume with its resources and worker kept together.
hdiutil create -srcfolder "$bundle" -volname 'Nest Accfactory Sign-in' \
  -format UDZO -fs APFS "$archive" >> "$log" 2>&1
image_sign_args=(--force --sign "$identity")
if [[ "$identity" != - ]]; then
  image_sign_args+=(--keychain "$keychain" --timestamp)
fi
codesign "${image_sign_args[@]}" "$archive"
codesign --verify --strict "$archive"
hdiutil verify "$archive" >> "$log" 2>&1
if [[ -n "$profile" ]]; then
  notarize "$archive" "$archive" "$output/$name.notarization.json"
  spctl --assess --type open --context context:primary-signature "$archive"
fi

# Exercise the mounted delivery rather than just the build directory. This checks
# the read-only layout, executable permissions and relative resource/worker paths.
mounted="$staging/mounted"
hdiutil attach -readonly -nobrowse -mountpoint "$mounted" "$archive" >> "$log" 2>&1
codesign --verify --all-architectures --strict "$mounted/nest-sign-in"
codesign --verify --all-architectures --strict "$mounted/Worker/SignIn.app"
SIGN_IN_DELIVERY="$mounted" "$directory/test/command.sh"
if [[ -n "$profile" ]]; then
  xcrun stapler validate "$mounted/Worker/SignIn.app"
  syspolicy_check distribution "$mounted/Worker/SignIn.app"
  codesign --verify --all-architectures --strict -R=notarized --check-notarization "$mounted/nest-sign-in"
  codesign --verify --all-architectures --strict -R=notarized --check-notarization "$mounted/Worker/SignIn.app"
fi
hdiutil detach "$mounted" -quiet
mounted=''
cp "$archive" "$output/$name.dmg"
cp "$metadata" "$output/$name.metadata.json"
(cd -- "$output" && shasum -a 256 "$name.dmg" > "$name.dmg.sha256")
printf '\nDMG: %s/%s.dmg\nOpen the disk image, then run: "/Volumes/Nest Accfactory Sign-in/nest-sign-in"\n' "$output" "$name"
if [[ -z "$profile" ]]; then
  printf 'Local test package; not notarized for public distribution.\n'
fi
