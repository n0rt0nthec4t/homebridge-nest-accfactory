# Cross-Platform Google Home Sign-In (`tools/sign-in/`)

Standalone Node.js session API and CLI for obtaining a Google Home SSO `refreshToken` and `deviceId` without macOS hardware. Kept isolated from the Homebridge plugin and `homebridge-ui/` while Phase 1 is validated.

- **Node.js scope:** Targets **Node.js 24.12+ and 26** (`engines.node: "^24.12.0 || ^26.0.0"`). `24.12.0` is the minimum Node 24 release with `--allow-inspector`. The Homebridge plugin's existing Node.js 22 support is unaffected.
- **Exclusion from npm package:** Lives under `tools/sign-in/` and is excluded from the published plugin package.

## Status: Callback Handoff Remains Unresolved

> **Important:** DevTools Console (`F12`) paste-back in `cli.mjs` is strictly for **development and testing**. It is **not** considered the finished user-facing workflow for `homebridge-ui/`.

Server-side unwrapping of `/embedded/setup/v2/safarivc` solves the Safari `User-Agent` gate so stock desktop browsers open the sign-in flow without flags or UA spoofing. However, completing the final callback handoff without local software remains blocked by protocol and browser constraints:

- `https://accounts.google.com/SafariVCRedirect` returns an unconditional HTTP `302` to `com.google.sso.<client>:/authCallback?login=code&authorization_code=...` (observed with both Chrome and Safari `User-Agent` headers). When no OS handler is registered, stock Windows Chrome and Firefox silently cancel navigation while staying parked on `/v3/signin/challenge/dp`, logging the blocked URL only in DevTools Console.
- `authadvice` rejects loopback `redirect_uri` values (`http://127.0.0.1:...` → `400 invalidRedirectUri`), and `app-context.json` contains no HTTPS callback scheme.
- `navigator.registerProtocolHandler` only permits `web+*` and safelisted schemes (rejecting `com.google.sso.*`).
- `X-Frame-Options`, Same-Origin Policy and COOP prevent a web UI from reading cross-origin popups or iframes.

Do not wire this module into `homebridge-ui/` until a user-facing callback handoff that meets project UX requirements (or an agreed limitation) is established in [Discussion #385](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/discussions/385).

## Provenance and Attribution

- **Challenge engine (`engine.mjs`), schema (`iosguard.proto`), and bundled reflection context (`context.json.gz`):** Ported from the archived `tools/macos-sign-in` Node.js implementation removed in commit `6273e9e` (repository history authored by `@n0rt0nthec4t`). The bundled 10-framework `context.json.gz` snapshot is verified by SHA-256 (`8b66b8796143febbe78c62deef586383ab11ca0d21f6d987beb549eb0d22f434`) before bounded decompression.
- **Session API (`sign-in.mjs`), standalone CLI (`cli.mjs`), Node Permission Model worker confinement, and baseline contract/sandbox tests:** Authored by `@nushor` (`Nick Bushor`, preserved commits from `nushor/homebridge-nest-accfactory@cross-platform-sign-in`).
- **Server-side `safarivc` `302` → `GlifSetupSafariVC` unwrapping, raw Console-line extraction, bounded catalogue-miss retries, `AbortSignal` / `cancel()` lifecycle, stale `sessionId` rejection, Node 24/26 `--permission` flag selection, and Phase 1 tests/docs:** Authored by `@no1knows`.

## Security and Isolation Model

- Challenge JavaScript returned by Google runs inside a dedicated `worker_threads` worker with `env: {}` and `resourceLimits: { maxOldGenerationSizeMb: 128 }`.
- Before spawning any worker or executing downloaded JS, `verifyWorkerRuntime()` checks the Node.js release and Permission Model flags and fails closed (`SIGNIN_CHALLENGE_FAILED` / `WORKER_UNSUPPORTED_RUNTIME`) on unsupported runtimes.
- **All supported runtimes (`^24.12.0 || ^26.0.0`):** `--permission` restricts worker filesystem reads strictly to `tools/sign-in/**`, `package.json`, `src/**` and `node_modules/**`, and denies filesystem writes, `child_process`, nested `worker_threads`, native addons, WASI and `inspector` (`--allow-inspector` was added in Node `24.12.0`). Inside the worker, guest code executes in a `vm.createContext` realm with `codeGeneration: { strings: true, wasm: false }`, dynamic `import()` disabled, no host/network globals (`fetch`, `WebSocket`, `process`, `require`), and bounded memory allocations (8 × 2 MiB host operations).
- **Node `^26.0.0` (`--allow-net`):** `--permission` additionally denies worker-level network/socket access (`--allow-net` was introduced in Node `25.0.0` and is absent in Node `24.x` releases through `24.24.0`). Callers that require OS/Permission-Model network denial can pass `requireNetworkDenial: true` to `createSignInSession`, which fails closed before running downloaded code on runtimes lacking `--allow-net`.
- Each challenge has a watchdog timeout (`10 s` default, configurable via `challengeTimeoutMs`) and supports cooperative cancellation via `AbortSignal` or `session.cancel()`, terminating the worker in `finally`. `session.cancel()` and `complete(..., { signal })` also abort, immediately release the session slot and track in-flight token exchanges until settlement, rejecting late results even if a custom adapter ignores the abort.
- Public `SignInError` instances map to fixed codes (`SIGNIN_SESSION_ACTIVE`, `SIGNIN_SESSION_EXPIRED`, `SIGNIN_NO_SESSION`, `SIGNIN_CANCELLED`, `SIGNIN_CHALLENGE_FAILED`, `SIGNIN_REQUEST_FAILED`, `SIGNIN_CALLBACK_INVALID`, `SIGNIN_EXCHANGE_FAILED`) with static messages and omit raw `error.cause` (reconstructing adapter-thrown `SignInError` instances from allowlisted codes), so credentials, authorization codes, `dsh` tokens and sign-in URLs never appear in error strings, `util.inspect(error)` or CLI output.

## Compatibility Matrix

| Platform / Browser | Status | Notes |
| --- | --- | --- |
| **Windows + Chrome (Incognito, stock)** | **Live-tested end-to-end** | Unwrapped `GlifSetupSafariVC` URL passed email → password → 2FA and exchanged for a valid refresh token with zero flags or UA overrides. Final `com.google.sso.*` redirect stays parked on `challenge/dp`; URL logged only in DevTools Console (`Failed to launch '...'`). |
| **Windows + Firefox (Private Window, stock)** | **Live-tested end-to-end** | Unwrapped `GlifSetupSafariVC` URL passed email → password → 2FA; `SafariVCRedirect` URL extracted and exchanged for a valid refresh token with zero flags or UA overrides. Final redirect stays parked on `challenge/dp`; URL logged only in DevTools Console (`Prevented navigation to “...”`). |
| **Linux + Chromium (UA-overridden)** | **Live-tested end-to-end (pre-unwrap)** | Verified by `@nushor` prior to server-side `302` unwrapping; not yet re-tested with unwrapped `GlifSetupSafariVC` URL. |
| **Windows + Edge (InPrivate, stock)** | **HTTP probe only (`200 OK`)** | Unwrapped `GlifSetupSafariVC` URL returned `200 OK` (`Sign in - Google Accounts`). Interactive sign-in not yet tested. |
| **macOS + Safari** | **HTTP probe only (`302`)** | Accepted `/embedded/setup/v2/safarivc` natively. Interactive sign-in not yet tested against unwrapped URL. |
| **macOS + Chrome / Firefox** | **Untested** | Expected to behave similarly to Windows based on protocol flow, pending live verification. |
| **Linux + Firefox** | **Untested** | Expected to behave similarly to Windows Firefox, pending live verification. |
| **iOS / Android (with Google Home app)** | **Incompatible** | OS immediately hands `com.google.sso.*` to the installed Google Home app, swallowing the authorization code. Use a desktop browser. |

### Known Catalogue Retry Behaviour

Google's `authadvice` endpoint randomly samples a small set of Objective-C classes per call. With the compact 10-framework `context.json.gz`:

- Typical live runs clear the gate in **1–20 attempts** (~1–5 seconds).
- Occasional runs hit longer retry streaks (we observed a **25-miss streak** of `UNSUPPORTED_CLASS` / `UNKNOWN_TYPE_ENCODING` before the next run cleared in 3 attempts). `createSignInSession` defaults to `maxCatalogRetries: 40` with a `250 ms` retry delay and supports injecting `{ catalog, maxCatalogRetries, retryDelayMs }`.
- A full 610-image Mac Catalyst snapshot (`~61k` classes) evaluated every challenge on attempt 1, **but Google rejected its digest at the device gate**, so the compact 10-framework snapshot remains the default.

## Usage (Development / Testing)

```bash
node tools/sign-in/cli.mjs --check     # Offline context and schema check (no Google requests)
node tools/sign-in/cli.mjs --url-only  # Print one unwrapped sign-in URL and exit
node tools/sign-in/cli.mjs             # Interactive sign-in (Console paste-back for testing)
node --test tools/sign-in/test/*.test.mjs
```

### Session API

```js
import { createSignInSession } from './tools/sign-in/sign-in.mjs';

let session = createSignInSession({
  maxCatalogRetries: 40,
  retryDelayMs: 250,
});
let { sessionId, authUrl, expiresAt, attempts } = await session.start();
let { refreshToken, deviceId } = await session.complete(pastedUrlOrConsoleLine, sessionId);
session.cancel(sessionId);
```
