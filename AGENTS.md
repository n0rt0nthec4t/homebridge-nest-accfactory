# homebridge-nest-accfactory — Agent Instructions

Apply these engineering standards to all code changes, reviews, refactors and bug fixes in this repository.

Read [CONTRIBUTING.md](CONTRIBUTING.md) for development setup and contribution requirements. Apply the general principles below and the sections covering the paths you change. Specific project and device requirements take precedence over general guidance.

## Project

`homebridge-nest-accfactory` provides HomeKit integration for Nest and Google Home devices through Homebridge.

Supported devices include cameras, doorbells, floodlight cameras, thermostats, Heat Links, Nest Protect, temperature sensors, Nest × Yale locks, weather accessories, and Home/Away accessories.

Preserve existing device support and compatibility unless the change intentionally modifies it.

## Planning and Reviewing Changes

1. Establish the expected behaviour from the request, callers, tests and protocol contracts. For a bug, identify the failing input or sequence and the observable result.
2. Trace the affected flow before editing. Include state ownership, asynchronous callbacks, persistence and failure paths where relevant. Check sibling implementations for the same failure.
3. Fix the cause at the narrowest boundary that owns the behaviour. For example, a transport-specific decoding error belongs in that transport. A scheduling error affecting both transports belongs in the shared streaming layer.
4. Preserve public interfaces, configuration defaults, persisted data, protocol behaviour, logging and errors that callers rely on. State any intentional compatibility change and what existing users need to do.
5. Keep the diff focused. Leave unrelated formatting, renaming, file moves and refactoring out of the change.

### Evidence Over Speculation

Base new guards, retries, fallbacks and compatibility branches on a credible failure mode supported by code, tests, protocol documentation or observed behaviour. For example, before retrying a timed-out device command, establish whether the device could already have applied it and whether repeating it is safe.

For reviews, explain how each finding can occur, which users or callers it affects and how to verify it. Distinguish observed failures from risks that still need confirmation.

## JavaScript Conventions

Apply these conventions to the plugin, settings UI, scripts and tests.

- Prefer `let` for local variables, including loop bindings, destructuring and local callbacks, even when assigned only once. Reserve `const` for named constants and fixed module-level bindings.
- Initialise class fields and local variables explicitly at declaration. Use `undefined` when there is no meaningful initial value. In `for...of` and `for...in` loops, the loop supplies the value.
- Use explicit string concatenation for dynamic strings. Do not use template literals.
- For boolean values and boolean-returning calls, use explicit comparisons such as `enabled === true` or `isReady() === false`. Preserve the distinction between an absent value and an explicit `false`.
- Use predicates such as `queue.length > 0` directly. Return or pass the comparison when a boolean is required instead of branching just to return `true` or `false`.
- Give new modules a short header explaining their purpose and responsibilities. Keep existing comments accurate when behaviour changes.

## Design and Refactoring

### SOLID Principles

#### SRP — Single Responsibility

Give each module, class and function one coherent responsibility and one primary reason to change. Separate responsibilities that evolve independently. Keep a cohesive sequence together when splitting it would obscure control flow, especially during startup, resource replacement and teardown. Length alone is a poor reason to split a function.

#### OCP — Open/Closed

When behaviour varies by device or protocol, extend the existing plugin, handler or adapter that owns the variation. Keep shared orchestration stable when its contract still fits. For example, implement protocol-specific startup and teardown in `doOpen()` and `doClose()`, leaving the public `StreamTransport` wrappers intact.

#### LSP — Liskov Substitution

Every implementation must honour the inputs, results, failure behaviour and lifecycle guarantees of its shared interface. If only a subset of inputs is valid, make that restriction explicit at the boundary. For example, `Streamer` must be able to close an already closed WebRTC or NexusTalk transport safely without checking which implementation it received.

#### ISP — Interface Segregation

Give each consumer only the data, methods and capabilities it needs. A settings UI component that displays a device name and model should be able to do so without receiving the full account record or its credentials.

#### DIP — Dependency Inversion

Keep device rules and UI decisions independent of concrete network, storage, filesystem, clock and process APIs. Use narrow interfaces where they improve isolation or testing. For example, keep HTTP/2 connection management in the transport layer so device plugins can work with device operations. Reuse existing boundaries before introducing another abstraction.

### DRY — Don't Repeat Yourself

Keep each shared rule in one authoritative place. Confirm that similar operations have the same meaning before combining them. Two APIs can use the same field name with different units or missing-value semantics. Keep their interpretations separate until the common rule is clear.

### KISS — Keep It Simple

Prefer Node.js and Homebridge primitives, existing project helpers and established local patterns. Choose code whose behaviour and failure paths a reader can follow locally. Avoid chains of wrappers that make a simple operation difficult to trace.

### YAGNI — You Aren't Gonna Need It

Require a current use case for new configuration, schemas, services, compatibility layers and extension points. Avoid building a general framework for a hypothetical future device or protocol.

### Helper Discipline

Check for an existing helper first. Extract logic when it clarifies a complex operation, encapsulates shared domain knowledge, isolates a meaningful boundary or materially improves testing.

- Keep simple one-off transformations near the caller. Avoid helpers that only forward arguments or rename a language or framework operation.
- Keep device-specific helpers with the device plugin. Move them into shared code only when callers share the same rule.
- Re-read the caller after extraction. Keep ownership, early returns and error handling visible where they affect the surrounding flow.

### Convention over Configuration

Follow existing defaults and inheritance rules. Prefer reliable capability detection over a new user setting. Add an option only when users genuinely need different behaviour, and preserve existing behaviour when the option is absent.

### Law of Demeter

Interpret complex external payloads in the layer that understands their schema. Expose the normalised values consumers need so an API layout change does not require edits throughout the plugin. Leave simple property access inline.

### Immutability

Create new state references where change detection depends on identity. Avoid mutating shared objects or arrays when callers expect a stable snapshot. Prefer controlled local mutation where it is unobservable and avoids unnecessary copies, particularly in media processing.

## Failure Handling and Resource Ownership

Treat parsing, imports, persistence, network requests, filesystem access and external commands as fallible. Handle errors where the caller can recover or report them meaningfully. Preserve valid state after a failed read or write and surface actionable failures without exposing sensitive data.

Identify the owner of each asynchronous operation, timer, listener, connection and child process. Bound externally driven work, including retries and concurrency. On cancellation, replacement or shutdown, release resources owned by that operation. Check ownership before applying late results or running cleanup that could affect a newer operation.

## Provenance and Attribution

Preserve accurate authorship, source history, copyright notices, licence notices, and attribution when modifying or reusing code.

Distinguish inherited implementation from subsequent contributions. Renaming, restructuring, translating, or extending existing code does not by itself establish independent development. Independent maintenance does not imply independent development.

When assessing code from a fork, establish its relationship to this project using commit history and actual code comparisons. Do not attribute inherited upstream functionality to the fork, or attribute the fork's original additions to upstream.

Support provenance statements with specific evidence and identify uncertainty where the history is incomplete. Do not infer authorship solely from repository ownership, package names, rewritten history, or project descriptions. Keep individual disputes and unsupported allegations out of project instructions.

## Runtime and Homebridge Support

- Use `engines.node` and `engines.homebridge` in `package.json` for the declared runtime ranges.
- The plugin supports Homebridge 2.6.0 or later within 2.x with Node.js 22.20.0 or later within Node 22, Node 24 and Node 26. Retain Node.js 22 support until 30 April 2027. Preserve independently supported standalone HAP environments in shared modules.
- Use Node.js APIs available across the declared range. When validating Node.js 26, check the specific Homebridge version in use and report the pairing tested.

## Homebridge Certification

Preserve Homebridge certification compliance when implementing or reviewing changes. Follow the official [Automatic Checks](https://developers.homebridge.io/#/certification/checks) and [Common Mistakes](https://developers.homebridge.io/#/certification/common-mistakes) guidance. Passing automated checks alone does not establish compliance.

## Repository Map

| Area | Path |
| --- | --- |
| Plugin entry point and configuration | `src/index.js`, `src/config.js`, `config.schema.json` |
| Account registration, authentication and credentials | `src/accounts/accounts.js`, `src/accounts/accountsession.js`, `src/accounts/credentials.js` |
| API clients, push receiver and gRPC transport | `src/api/protobuf.js`, `src/api/homegraph.js`, `src/api/homegraphpush.js`, `src/api/grpctransport.js` |
| Resource routing, device discovery and accessory reconciliation | `src/system.js`, `src/devices.js`, `src/plugins/` |
| Shared accessory lifecycle | `src/HomeKitDevice/HomeKitDevice.js` |
| Shared streaming and transport interface | `src/camera/streamer.js`, `src/camera/streamtransport.js` |
| Camera transports | `src/camera/webrtc.js`, `src/camera/nexustalk.js` |
| FFmpeg probing and capabilities | `src/camera/ffmpeg.js` |
| Settings UI, account workflow and request handlers | `homebridge-ui/public/app.js`, `homebridge-ui/public/accounts.js`, `homebridge-ui/server.js` |
| Support dumps | `src/supportdump.js` |

## Documentation and JSDoc

Update existing JSDoc when a change makes it inaccurate. Add new JSDoc only when the task requests documentation, a new public or shared API needs a documented contract, or the surrounding documented interface requires it.

Document the actual parameters, return values and callback contracts. Reuse existing types and describe meaningful object shapes, optional fields, defaults and units where known. Avoid inventing fields or repeating obvious syntax.

Use ordinary comments for non-obvious implementation reasoning, protocol behaviour, lifecycle decisions, compatibility requirements, workarounds, and failure handling.

## HomeKitDevice

`HomeKitDevice` provides the shared accessory lifecycle and HomeKit abstraction. Changes affecting it can impact many device types and runtime environments.

When changing its integration or callers, identify and verify the affected paths from this list:

- Homebridge HAP
- Standalone HAP-NodeJS where supported
- Optional Homebridge Matter
- Cached Homebridge accessories
- Accessory registration and removal
- Persistence
- Lifecycle messages including `ADD`, `UPDATE`, `REMOVE`, and `SHUTDOWN`
- Existing accessory identity

Preserve the accessory UUID derived by `HomeKitDevice.generateUUID` from the plugin name and device serial number. Preserve each existing HAP service's type UUID and the subtype supplied by its device plugin, including where a subtype is absent. When changing device mapping or registration, check that an existing cached accessory and its services still resolve to the same identities.

Fix genuinely shared lifecycle behaviour in `HomeKitDevice`. Keep device-specific behaviour in the relevant device plugin.

## Nest and Google APIs

`Accounts` selects Protobuf by default, including for unmigrated Nest accounts. Only Google Home accounts with `useHomeGraph === true` select HomeGraph as their primary API. The legacy Nest REST device API has been removed. Preserve supported Nest sign-in and the account-scoped HomeGraph camera ID lookup used by Protobuf.

- `AccountSession` owns authentication and refresh. API clients own source caches, subscriptions and retries. Preserve Protobuf Observe recovery, HomeGraph push delivery and reconciliation polling, including backoff, reconnect and shutdown. Check that superseded sessions cannot commit updates.
- `Accounts` serialises notifications per account. `System` acknowledges source batches when it commits them to the cache, independently of HomeKit delivery. Propagate a rejected batch to the producing client so it can recover.
- Compare Protobuf and HomeGraph schemas, units, absent values and update semantics before normalising equivalent states. Keep source-specific interpretation and fallback in the device mapper. Establish which supported devices rely on a fallback before removing it.
- When multiple resources represent one accessory, preserve the selection rules in `src/system.js`. A partial update can refresh the current owner. Replacing it requires a complete mapping and, across accounts, higher source priority. Route reads and writes through the selected account and source, including only related resources declared by the mapper.

## Cameras and Doorbells

Trace camera changes across the affected layers, including camera plugin logic, `Streamer`, `StreamTransport`, WebRTC, NexusTalk, FFmpeg, RTP/H264 handling, media timelines, jitter buffering, snapshots, HomeKit live streaming, HomeKit Secure Video, and two-way audio.

Keep transport-specific behaviour in the relevant transport implementation. Keep genuinely protocol-independent media scheduling, buffering, lifecycle, and output behaviour in the shared streaming layer.

When changing streaming lifecycle behaviour, identify and verify the affected transitions from this list:

- Startup and source acquisition
- Replacement and reconnect
- Requested stop and unexpected termination
- Stale sessions
- HomeKit failing to send a STOP request
- Asynchronous teardown
- Application shutdown

A stale or stopping stream must not tear down its replacement.

## HomeKit Secure Video

HKSV is required for supported camera and doorbell accessories.

For changes affecting recording, identify and verify the affected parts of the recording path:

- Decoder-safe H264 startup
- SPS/PPS availability
- Keyframe handling
- MP4 initialisation
- Recording session teardown
- FFmpeg encoder behaviour
- Hardware and software encoding
- HomeKit recording lifecycle behaviour

Do not assume behaviour verified for live streaming is automatically correct for HKSV recording.

## FFmpeg

Camera live streaming, HKSV recording, and talkback depend on FFmpeg.

- Use `FFMPEG_VERSION` in `src/consts.js` as the minimum-version requirement, enforced through `FFmpeg.hasMinimumSupport` in `src/camera/ffmpeg.js`.
- Keep required codec checks enforced.
- Preserve software encoding fallback where supported.
- Select hardware acceleration only when the relevant encoder is actually usable.
- Raspberry Pi DRM graphics nodes are not evidence of NVENC, QSV, or VAAPI encoding support.
- Raspberry Pi V4L2 encoder detection must identify the encoder rather than assuming a fixed `/dev/video*` number.

Avoid unnecessary FFmpeg probes, particularly in frequently constructed or latency-sensitive paths.

## Streaming Performance

RTP processing, jitter buffering, H264 handling, media timelines, and output scheduling are latency-sensitive paths.

Be particularly cautious about introducing:

- Repeated packet or queue scans
- Repeated sorting
- Unnecessary buffer copies
- Unbounded queues
- Synchronous external operations
- Repeated codec parsing
- Diagnostics work when diagnostics are disabled

Preserve bounded buffering, decoder recovery, and stream correctness. Support any performance improvement claim with evidence.

## Native HomeKit Functionality

Follow the [native HomeKit functionality policy in CONTRIBUTING.md](CONTRIBUTING.md#native-homekit-functionality) when implementing or reviewing device functionality.

Only expose device functionality through HomeKit services and characteristics that accurately represent its purpose. Prefer standard HomeKit representations. A custom characteristic can be appropriate when it accurately represents a real device capability and follows the identifier, data type, permission, and value requirements in `CONTRIBUTING.md`. A project maintainer decides whether to accept a new custom characteristic. An explicit implementation request from a maintainer is sufficient authorisation to proceed.

Do not create artificial switches, outlets, lights, or other unrelated services to work around missing native HomeKit functionality. Do not repurpose standard HomeKit characteristics or their defined values to represent unrelated device functionality.

Where no appropriate HomeKit representation exists, leave the functionality unexposed. Making a workaround optional or disabled by default does not make it acceptable.

## Device Plugins

Device plugins own interpretation and behaviour specific to their Nest or Google device type.

- Preserve existing HomeKit service and characteristic identity where possible.
- Update service state without recreating the service.
- Add or remove optional services according to actual device capability and configuration.
- Expose controls only for operations the underlying device supports.
- Keep device-specific workarounds in the relevant plugin unless evidence establishes that the behaviour is shared.

## Configuration

Preserve the meaning, defaults and precedence of plugin, account, home and device settings, including per-device overrides. Keep `src/config.js`, `config.schema.json`, the settings UI and user documentation consistent. Check both inherited and explicitly overridden values when changing an option.

## Homebridge Settings UI

- Keep the configuration draft and ordered writes in `homebridge-ui/public/app.js`. Homebridge owns persistence and dismissal. Preserve unknown fields, unrelated accounts and existing overrides. Opening settings or discovering a device must not create an override.
- Keep account verification and discovery coordination in `homebridge-ui/public/accounts.js`. Discard stale replies after an account changes or is removed. Before applying a reconnect, check that its target still matches the account the user reviewed.
- Keep server checks isolated and bounded. Use the shared credential validator and send only the fields needed for the selected account type. Distinguish valid input from successful authentication. Keep credentials and sign-in URLs out of error messages and diagnostics.
- Preserve saved entries when discovery is partial or fails. Verify that refreshing one account leaves other accounts' results intact. Exercise exclusions, failed checks, retries and out-of-order replies when changing discovery.
- For editing or persistence changes, test invalid input, rapid edits, failed writes and recovery. Save and reopen settings to verify that explicit values such as `false`, inherited defaults and unrelated fields survive.
- `scripts/build.js` generates `constants.js`, `credentials.js` and `duration.js` in `homebridge-ui/public/`. Edit the source or generator and run `npm run build` before checking the generated UI. The settings server also imports built modules from `dist/`.

## Logging and Support Dumps

Keep normal logs useful without flooding them with expected camera, network, polling, or lifecycle events. Put detailed streaming and protocol diagnostics in debug logging or support dumps where appropriate.

Keep support-dump collection bounded and avoid significant background processing when it is disabled.

Never expose Nest or Google authentication credentials, cookies, OAuth tokens, or other secrets in logs or support dumps.

When suppressing expected errors or warnings, preserve visibility of unexpected variants that may indicate a real failure.

## Security

Follow the [security guidance in CONTRIBUTING.md](CONTRIBUTING.md#security). Identify where external data, credentials or privileges enter the changed flow. Validate inputs before they affect routing, storage, commands or state. Enforce ownership and authorisation where the operation runs. An account or device identifier alone does not establish permission.

Limit privileges and credential access to what each operation needs. Minimise collection, copying and retention of secrets. Keep untrusted input separate from executable syntax. Preserve these protections during failure, cancellation, retry and recovery. Test relevant invalid inputs, ownership violations and failure paths.

When changing security-sensitive code, verify the affected paths:

- For authentication, session refresh, or device routing, preserve TLS certificate validation and check that credentials, device data, and commands stay scoped to the correct account and device. When changing refresh or reconnect behaviour, check whether a response from a superseded session can affect the current session.
- For logging or support dumps, prevent secret disclosure and check redaction in debug output and error paths as well as normal output. Use fabricated credentials in regression tests.
- For FFmpeg or other external commands, pass arguments separately from the executable and keep shell execution disabled. Validate externally supplied values against the expected type, range, format, and supported protocols where applicable.
- For Nest and Google input, validate source-specific data before using it to select accounts or devices, construct requests, or update accessory state. Reject unsupported or unauthorised commands without reporting success. Preserve bounded queues, buffers, retries, and resource cleanup in the affected paths.
- For dependency security fixes, check the resolved version in the lockfile, including affected transitive dependencies.

Report the security checks performed and any affected live paths that remain unverified.

## Dependencies

Reuse the runtime or an existing dependency where it meets the requirement. When adding a dependency, explain the gap it fills and verify compatibility with the declared runtime ranges.

## Project Documentation

- During alpha or beta development, record meaningful changes under the current pre-release heading in `PRERELEASE_NOTES.md`. Each heading covers that release only. After publication, use `[Unreleased]` until the next version is assigned. If no target heading exists, flag it and leave version assignment to release preparation.
- Describe the outcome for users or maintainers, including any compatibility impact or migration steps. Follow existing categories and avoid empty sections, duplicate entries and lists of edited files. Skip routine formatting, typo and comment-only changes.
- When preparing a final release, consolidate meaningful outcomes into `CHANGELOG.md`.
- Shared modules such as `HomeKitDevice` may maintain a separate code-date changelog. Follow the module's existing convention and reuse the current date heading where present.
- Update existing code-version dates in modified source files using the task environment's current date in `YYYY.MM.DD` format. Use the local date as a fallback. Find these dates with `rg -n -i 'code version' src homebridge-ui scripts test`. Leave generated copies to the build.

### Changelog Accuracy

Check each entry against the implementation, tests and documented behaviour. Distinguish automated coverage from live verification. Avoid claims about performance, compatibility or security that the evidence does not establish.

Keep changes under the version that shipped them. Correct historical facts or links only with supporting evidence, preserving the original version, release date and outcome. Record a later fix in the release that delivers it.

### Release Preparation

Change versions only when release work is requested. Follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html) and assess compatibility against the public contract, including configuration and persisted data. For stable releases, use the highest applicable increment across the release. Breaking changes require a major increment, compatible features and deprecations a minor increment, and compatible fixes a patch increment.

Keep version metadata, applicable lockfiles, changelog headings and intended tags consistent. Move only the confirmed release's entries out of `[Unreleased]`, retaining that heading for future work. Use the actual release date in `YYYY-MM-DD` format and verify comparison or tag links where present. Ship corrections to published code in a new version. Preparing a release does not authorise tagging or publishing it.

## Repository-Specific Verification

| Check | Command |
| --- | --- |
| Tests | `npm test` |
| Lint | `npm run lint` |
| Tests with coverage | `npm run test:coverage` |
| Build | `npm run build` |
| Lint, coverage, and build | `npm run check` |

Start with the smallest check that exercises the change. Add regression tests for observable behaviour, including relevant failure and recovery paths. Use unit tests for deterministic logic and flow tests for interactions across layers. For device controls, exercise both incoming updates and outgoing HomeKit writes. Isolate external dependencies at their boundaries without rewriting production code in tests.

Broaden testing for shared or critical changes. Run `npm run check` before submitting a change. Follow the [coverage requirements](CONTRIBUTING.md#making-changes). New production modules require test coverage and an entry in `test/coverage-baseline.json`. Preserve per-module coverage floors.

For streaming and HKSV, follow affected behaviour across the transport, `Streamer`, FFmpeg and HomeKit boundaries. For shared `HomeKitDevice` changes, check the affected lifecycle paths and HAP environments. Exercise both Protobuf and HomeGraph when either can produce the affected input. For source selection changes, verify accessory identity and command routing after switching APIs and restarting.

Report which affected paths were exercised and identify any relevant paths that could not be checked. Hardware-specific behaviour that cannot be exercised locally must be identified as **not hardware-verified**. Do not treat successful unit tests as evidence that camera hardware, FFmpeg hardware acceleration, Google or Nest backend behaviour, or physical HomeKit devices have been verified.

## Final Review

- Re-read the diff alongside the affected callers. Check that it addresses the cause, preserves unrelated behaviour and leaves no accidental changes, stale comments or debugging output.
- Check that tests exercise the intended outcome and that documentation, version dates and release notes agree with the implementation.
- Summarise what changed and why. List the checks actually run and their results. Identify skipped or blocked checks separately and explain any remaining uncertainty.
