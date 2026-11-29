#!/bin/bash
# Nest Accfactory Sign-in - host protocol and runtime checks
# Compile the shared protocol/reflection modules against macOS Foundation. Test
# resources and signatures belong to a disposable bundle outside the checkout.
set -euo pipefail
root=$(cd -- "$(dirname -- "$0")/.." && pwd)
staging=$(mktemp -d "${TMPDIR:-/private/tmp}/nest-ios-runtime-checks.XXXXXX")
trap 'rm -rf -- "$staging"' EXIT
app="$staging/Checks.app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
xcrun clang -fobjc-arc -c "$root/NativeMetadata.m" -o "$staging/NativeMetadata.o"
xcrun swiftc -import-objc-header "$root/NativeMetadata.h" "$staging/NativeMetadata.o" -parse-as-library "$root/Enrollment.swift" "$root/Runtime.swift" "$root/test/NativeTests.swift" \
  -module-cache-path "$staging/ModuleCache" -framework JavaScriptCore -framework CoreImage -o "$app/Contents/MacOS/Checks"
cp "$root/app-context.json" "$root/challenge.js" "$app/Contents/Resources/"
codesign --force --sign - "$app"
"$app/Contents/MacOS/Checks"
