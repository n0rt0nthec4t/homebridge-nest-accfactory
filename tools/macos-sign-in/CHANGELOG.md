# Changelog

Notable changes to Nest Accfactory Sign-in are documented here. The tool is
versioned independently of the Homebridge plugin.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this tool follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.1] - 2026-12-13

### Changed

- The bundled sign-in worker now carries its own stapled Apple notarization ticket alongside the signed and stapled disk image. This addresses the missing ticket diagnostic investigated in [#383](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/issues/383). The reported launch failure on macOS 26.6.2 still needs confirmation.

## [0.1.0]

### Added

- Google Home sign-in from Terminal using Google's system authentication window, including password and passkey support.
- Refresh token and device ID output for account setup in the Nest Accfactory Homebridge UI.
- Universal macOS binaries for Apple Silicon and Intel Macs running macOS 14 or later.
- Persistent installation identifiers without saving account credentials.
- Standalone DMG distribution with Developer ID signing, a stapled Apple notarization ticket and SHA-256 checksums.
