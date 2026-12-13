# Nest Accfactory Sign-in

A command-line tool that gets the refresh token and device ID needed to connect
a Google Home account to Nest Accfactory. Sign in through Google's system browser
window, then copy the details into the Homebridge plugin.

Homebridge can run on another computer, including a Raspberry Pi or Linux server.
This tool obtains **Google Home** credentials; Nest website credentials are not
included.

## Requirements

- A **v1.0.0 beta** of the Nest Accfactory plugin. Only these releases support Google Home sign-in.
- macOS 14 or later.
- An Apple Silicon or Intel Mac. The universal download includes both architectures;
  Intel sign-in is not yet hardware-verified.
- A Google account with access to your Google Home devices.

The download runs without Node.js or Xcode.

## Connect your account

1. Download `Nest-Accfactory-Sign-In-<version>-macOS-universal.dmg` from
   [GitHub Releases](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/releases/tag/mac-sign-in-v0.1.1)
   and double-click it to open the **Nest Accfactory Sign-in** disk image.
2. Open Terminal and run:

   ```sh
   "/Volumes/Nest Accfactory Sign-in/nest-sign-in"
   ```

3. Complete Google's sign-in prompts using your password or passkey.
4. In the Nest Accfactory Homebridge UI, open **Google Home → Connect account**.
5. Copy the printed **Refresh token** and **Device ID** into the matching fields.
6. Choose **Check Connection**, review the result and save the account.

The command exits after printing your details. Press Ctrl+C or close Google's
sign-in window to cancel.

Keep the disk image mounted until the command finishes. Run `nest-sign-in` from
Terminal; do not double-click the executable or open the internal worker app.
You can eject the disk image afterwards.

## Credentials and security alerts

Your password and passkey are handled by Google's system authentication window.
The tool prints the refresh token to Terminal and does not save it to a file or
preferences. Only generated installation identifiers are retained between runs.

Terminal scrollback contains the printed token. Keep it private and do not include
it in screenshots, logs or support requests.

Google may send a new-sign-in alert. Check the account, time and activity against
the sign-in you initiated. Google controls the device label shown in the alert;
review unexpected activity through your Google Account security settings.

## Troubleshooting

- **No such file or directory:** open the downloaded DMG before running the
  Terminal command. The volume should be named **Nest Accfactory Sign-in**.
- **Missing resources or worker:** run the command from the mounted disk image;
  do not copy the executable out on its own.
- **Sign-in cancelled or failed:** close the authentication window and run the
  command again. Report the helper version, macOS version and fixed error message
  if the failure persists.
- **Connection check fails:** paste both fields from the same completed attempt
  into a **Google Home** account in the plugin.

Do not include tokens, cookies or full sign-in URLs in reports.

## Build from source

Building requires full Xcode with the macOS and iOS SDKs. From this source directory:

```sh
./build.sh --check
./build.sh
```

The build produces a universal DMG, a SHA-256 checksum and release
metadata under `/private/tmp/Nest Accfactory Sign-in CLI Build`. The default build
uses an ad-hoc signature for local testing. Use `--out /path` to choose another
output directory.

For a Developer ID-signed and notarized package:

```sh
./build.sh \
  --identity 'Developer ID Application: …' \
  --notary-profile 'YourNotarizationProfile'
```

The build submits the worker and then the disk image to Apple for notarization.
The image includes the Google Home app context and receipt. The build collects
no user credentials. Both the worker and the image carry stapled tickets.

`--keychain` and `--notary-keychain` select explicit keychains. The corresponding
environment defaults are `MAC_SIGNING_IDENTITY`, `MAC_SIGNING_KEYCHAIN`,
`MAC_NOTARY_PROFILE` and `MAC_NOTARY_KEYCHAIN`.

The helper is versioned independently of the plugin, using [CHANGELOG.md](CHANGELOG.md).
`--metadata` prints release metadata; `--unsigned` compiles without signing or DMG
packaging. A `--tag mac-sign-in-v<version>` build requires Developer ID signing
and a notarization profile.

Build checks use fabricated data and never contact Google or open sign-in. To
check a mounted disk image without opening Google sign-in:

```sh
"/Volumes/Nest Accfactory Sign-in/nest-sign-in" --check
```

## Automatic builds and releases

Changes to this folder or its workflow run the helper checks on Apple Silicon and
Intel GitHub runners. Pull requests and pushes to `main` build a universal test DMG
and attach it to the Actions run for seven days. These builds use ad-hoc signing;
they are for testing and are not notarized release downloads. No Google sign-in
runs in CI.

To publish a release, commit the helper source and workflow, then push
its version tag:

```sh
git tag mac-sign-in-v0.1.1
git push origin mac-sign-in-v0.1.1
```

The tag must match a version in the helper changelog. After both runners pass, the
release job signs, notarizes and staples the worker before packaging it in a
signed, notarized and stapled universal DMG. After checking the mounted package,
it publishes only the DMG. Release notes include its checksum and Terminal
instructions. A matching
draft is reused, including an untagged draft with the exact helper/version title.
Published versions are never replaced. The helper is not marked as the repository's
Latest release. Plugin versions and npm publishing are separate.

The repository needs these Actions secrets before a release tag can succeed:

| Secret | Value |
| --- | --- |
| `MAC_SIGNING_CERTIFICATE` | Base64-encoded Developer ID certificate/private key exported as a password-protected `.p12`. |
| `MAC_SIGNING_PASSWORD` | Password for that `.p12` file. |
| `MAC_SIGNING_IDENTITY` | Full Developer ID Application signing identity. |
| `MAC_NOTARY_API_KEY` | Contents of an App Store Connect API `.p8` key. |
| `MAC_NOTARY_KEY_ID` | API key identifier. |
| `MAC_NOTARY_ISSUER_ID` | API issuer identifier. |

Signing credentials are imported into an ephemeral runner keychain and removed
after the release build. Pull-request jobs do not receive these secrets. The
local `TrailBridge` Keychain profile is not available on GitHub runners.

Commit source files, not build output or `release/` artifacts. The helper remains
excluded from the plugin's npm package.
