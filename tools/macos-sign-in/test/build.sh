#!/bin/bash
# Nest Accfactory Sign-in - release metadata checks
# Verify version/notes validation and distribution requirements with temporary
# changelogs. No signing keys, Xcode build, Google traffic or application launch.
set -euo pipefail
root=$(cd -- "$(dirname -- "$0")/.." && pwd)
staging=$(mktemp -d "${TMPDIR:-/private/tmp}/nest-sign-in-build-checks.XXXXXX")
trap 'rm -rf -- "$staging"' EXIT
count=0

# Metadata is machine-readable even when notes contain quotes or multiple lines.
printf '## [1.2.3-beta.2]\n\n### Added\n\n- Sign in with "Google".\n- Keep notes.\n' > "$staging/notes.md"
"$root/build.sh" --metadata --changelog "$staging/notes.md" > "$staging/result.json"
[[ $(plutil -extract version raw -o - "$staging/result.json") == 1.2.3-beta.2 ]]
[[ $(plutil -extract prerelease raw -o - "$staging/result.json") == true ]]
[[ $(plutil -extract tag raw -o - "$staging/result.json") == mac-sign-in-v1.2.3-beta.2 ]]
[[ $(plutil -extract architectures.0 raw -o - "$staging/result.json") == arm64 ]]
[[ $(plutil -extract architectures.1 raw -o - "$staging/result.json") == x86_64 ]]
[[ $(plutil -extract minimumMacOS raw -o - "$staging/result.json") == 14.0 ]]
count=$((count + 6))
for value in 01.2.3 1.2 1.2.3-beta.01 '../invalid'; do
  if "$root/build.sh" --metadata --version "$value" --changelog "$staging/notes.md" > /dev/null 2>&1; then
    printf 'FAIL: accepted invalid semantic version\n' >&2; exit 1
  fi
  count=$((count + 1))
done
if "$root/build.sh" --metadata --version 1.2.4 --changelog "$staging/notes.md" > /dev/null 2>&1; then
  printf 'FAIL: accepted missing release notes\n' >&2; exit 1
fi
count=$((count + 1))
printf '## [1.2.3]\n\n### Added\n' > "$staging/empty.md"
if "$root/build.sh" --metadata --changelog "$staging/empty.md" > /dev/null 2>&1; then
  printf 'FAIL: accepted empty release notes\n' >&2; exit 1
fi
count=$((count + 1))
if "$root/build.sh" --tag mac-sign-in-v0.1.0 > /dev/null 2>&1; then
  printf 'FAIL: permitted a release without Developer ID and notarization\n' >&2; exit 1
fi
count=$((count + 1))
if "$root/build.sh" --metadata --tag mac-sign-in-v9.9.9 > /dev/null 2>&1; then
  printf 'FAIL: accepted mismatched release tag\n' >&2; exit 1
fi
count=$((count + 1))
if "$root/build.sh" --notary-profile fixture --identity - > /dev/null 2>&1; then
  printf 'FAIL: permitted notarization with an ad-hoc identity\n' >&2; exit 1
fi
count=$((count + 1))
printf 'PASS: %s build-metadata and distribution-boundary checks.\n' "$count"
