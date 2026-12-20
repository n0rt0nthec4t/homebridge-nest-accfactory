# Changelog

Notable changes to the Nest Accfactory cross-platform sign-in module are
documented in this file. The module is versioned independently of the Homebridge
plugin and, when published, is excluded from the plugin's npm package.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this tool follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `createSignInSession` public API with single-use, TTL-bound attempt state and
  fixed-code errors omitting raw `cause` so URLs, codes or tokens never leak
  through error strings or `util.inspect(error)`.
- Standalone `cli.mjs` with interactive sign-in, `--url-only` and offline
  `--check` modes; failure output is limited to fixed codes.
- Offline contract tests under `test/` covering the session lifecycle, TTL
  expiry, single-use attempts, error-code mapping and credential redaction
  using fabricated fixtures at the injected `post` boundary.
- Challenge worker runs under Node's Permission Model (`--permission`, no
  `--experimental-permission` fallback) with fail-closed `verifyWorkerRuntime()`
  preflight before spawning a worker: across `^24.12.0 || ^26.0.0`, file reads
  are confined to the module runtime files and writes, `child_process`, nested
  workers, addons, WASI and `inspector` are denied; on Node `^26.0.0`
  (`--allow-net`, added in Node `25.0.0` and absent in Node `24.x`), network
  access is also denied at the worker boundary. Passing
  `requireNetworkDenial: true` fails closed where `--allow-net` is absent.
  Contract tests probe a worker with the real flag set and verify guest failure
  paths (`vm` escape attempt, WebAssembly and dynamic `import()` disabled,
  timeout termination, allocation limit and runtime preflight fail-closed).
- Server-side `unwrapPresentationUrl()` follows the thin Safari-UA-gated
  `/embedded/setup/v2/safarivc` `302` redirect to `GlifSetupSafariVC` and
  re-attaches `#igresponse=...` verbatim (preserving raw base64 `=` padding) so
  stock Windows Chrome and Firefox complete sign-in without browser flags or UA
  overrides.
- Bounded catalogue-miss retries (`UNSUPPORTED_CLASS` / `UNKNOWN_TYPE_ENCODING`,
  default `maxCatalogRetries: 40`), injectable `{ catalog, maxCatalogRetries,
  retryDelayMs, resolveUrl, sleep, challengeTimeoutMs }`, cooperative
  `AbortSignal` / `cancel()` support (`SIGNIN_CANCELLED`) covering both
  `start()` and in-flight `complete()` token exchanges (tracking cancelled
  exchanges until settlement and rejecting late results even if an adapter
  ignores the abort), and stale `sessionId` rejection in
  `complete(pasted, sessionId)`.
- Console-line URL extraction in `callbackCode()` for Chrome (`Failed to launch`)
  and Firefox (`Prevented navigation to`) blocked-navigation lines during
  development/testing.
- `README.md` documenting unresolved callback handoff constraints, provenance,
  security isolation, browser/platform compatibility matrix and observed
  catalogue retry streaks.
- Standalone `package.json` targets Node 24.12+/26 (`^24.12.0 || ^26.0.0`);
  plugin Node 22 support is unchanged.
- SSO challenge engine derived from the archived `tools/macos-sign-in` Node
  implementation removed in `6273e9e` and extended with Node Permission Model
  worker confinement, server-side `safarivc` redirect unwrapping, cancellation
  and Console callback extraction. The core engine and bundled reflection
  context are inherited implementation from this repository's history; the
  session API and cross-platform presentation work are new contributions.
  Verified live against Google endpoints on Linux and Windows (see discussion
  #385).
