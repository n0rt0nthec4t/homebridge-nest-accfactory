# Changelog

Notable changes to the Nest Accfactory cross-platform sign-in module are
documented in this file. The module is versioned independently of the Homebridge
plugin and, when published, is excluded from the plugin's npm package.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this tool follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `createSignInSession` public API with single-use, TTL-bound attempt state and
  fixed-code errors that never carry URLs, codes or tokens.
- Standalone `cli.mjs` with interactive sign-in, `--url-only` and offline
  `--check` modes; failure output is limited to fixed codes.
- Offline contract tests under `test/` covering the session lifecycle, TTL
  expiry, single-use attempts, error-code mapping and credential redaction
  using fabricated fixtures at the injected `post` boundary.
- Challenge worker now runs under Node's Permission Model: file reads are
  confined to the module runtime files and child-process access is denied;
  contract tests probe a worker with the real flag set. Network enforcement
  applies automatically on Node versions where the Permission Model covers
  net (not Node 22, where isolation rests on the guest realm's absent host
  bindings).
- Ported SSO challenge engine, unchanged from the archived
  `tools/macos-sign-in` Node implementation removed in `6273e9e`. The engine
  and its bundled reflection context are inherited implementation from this
  repository's history; the session API and cross-platform presentation work
  are new contributions. Verified live against Google endpoints on Linux and
  Windows (see discussion #385) before porting.
