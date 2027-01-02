# Prerelease Changelog

Notable recorded prerelease changes to `homebridge-nest-accfactory` are documented in this file.
Entries describe each alpha or beta release individually and are not cumulative. Stable releases are recorded in [CHANGELOG.md](CHANGELOG.md).

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Cameras now request up to `FULL_HIGH` (1080p) from Google for streaming and recording. Google and the camera determine the actual resolution. This leaves the saved camera quality setting unchanged.

### Fixed

- Camera audio and video can resume clock synchronisation after a confirmed sender clock reset without restarting the stream.

## [1.0.0-beta.27.test.1]

**Camera redesign preview** — This opt-in build uses the npm `test` tag. To try it, install `homebridge-nest-accfactory@1.0.0-beta.27.test.1`. To return to beta.27, install `homebridge-nest-accfactory@1.0.0-beta.27`.

> [!IMPORTANT]
> **Cameras and doorbells now require Google Home and WebRTC.** NexusTalk support has been removed.
> If you still manage a camera in the Nest app, [transfer it to Google Home](https://support.google.com/googlehome/answer/13038234?hl=en) before upgrading. Cameras that only support NexusTalk can no longer stream or record through this plugin.
>
> Look for a warning triangle in the **Devices** tab of the plugin settings. Open the camera’s settings for transfer instructions. You can keep your existing HomeKit pairing.

> [!NOTE]
> **Using a custom FFmpeg build?** Check that it includes the NUT demuxer. Live video and recordings now use a direct pipe to FFmpeg instead of a local RTSP server.

### Added

- **Nest × Yale locks** — HomeGraph can now show the auto-lock duration in HomeKit when Google Home reports the selected setting and available options. HomeKit updates the upper limit when the available options or data source change. Changes through HomeGraph will fail until write support is available. Protobuf controls are unchanged.

### Changed

- Live views and recordings share one WebRTC connection per camera. Each viewer can catch up independently without affecting recordings or other viewers.
- Standard HomeKit adjusts the live video buffer between 200 and 300 ms. In Modern HomeKit, HAP controls playback timing and the plugin requests the highest quality in use without changing your Google Home settings.
- Modern HomeKit uses HAP’s default session limits per camera (five local and six WebRTC). **Maximum simultaneous viewers** now appears only for standard HomeKit.
- Standard HomeKit logs completed recordings at info level. Modern HomeKit logs each confirmed upload with its clip duration. Tier and recording failures include the cause when available. Enable debug logging for recording starts, Modern HomeKit session endings and segment counts.
- Camera diagnostics identify Google stream failure reasons and distinguish queue time from FFmpeg processing time by matching frame timestamps. Streams that skip encoding report frame counts. Enable Video processing logging to collect receiver statistics and relative arrival delay when Google supplies timing data.
- Updated ESLint Stylistic to `6.1.1`, the TypeScript ESLint parser to `8.77.0` and `globals` to `17.15.1`. Runtime dependencies are unchanged.

### Fixed

#### Cameras and doorbells

- Cameras retry immediately after an isolated interruption. Repeated failures back off until video flows steadily for 15 seconds, so a single picture no longer resets the retry delay.
- Reduced buffering in Intel Quick Sync (QSV) video encoding so frames can reach HomeKit sooner when camera input pauses.
- Fixed green and scrambled video in Modern HomeKit with VAAPI HEVC encoding. Thanks to [@leedsdg](https://github.com/leedsdg) for [reporting the issue and testing the fix on an AMD Radeon RX 560](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/issues/392#issuecomment-8164674545).
- Modern HomeKit preserves microphone and speaker mute settings across Nest updates. Disabling audio in Nest still blocks audio and talkback.
- Modern HomeKit avoids reserving unused UDP audio ports and keeps VAAPI output dimensions fixed before hardware upload when the source resolution changes.
- New Modern HomeKit tiers wait for a fresh keyframe so remote views start closer to live video. A 640×360 preview fills the requested 16:9 HD tier so the stream can show full detail when HD arrives.
- WebRTC allows more time for missing packets on slower connections and waits for an incoming keyframe before requesting another. Bitrate estimates follow source changes. After a track or resolution change, playback waits for a keyframe with matching decoder settings.
- Long-running live streams now adjust to sustained changes in frame arrival timing to prevent delay building up. Standard HomeKit recordings keep their pre-roll. Audio and video keep their timing when a camera reconnects or switches to an offline image.
- Improved audio and video synchronisation at startup and during long streams, including when only one track supplies clock reports.
- Pending snapshots no longer delay camera startup. Reconnection can proceed while Google acknowledges the previous session’s end. A timeout from an old viewer can no longer stop its replacement.
- Standard HomeKit respects camera privacy when restoring the recording buffer and retries failed connections without interrupting other devices.
- Standard HomeKit cancels withdrawn recording requests and checks both talkback ports before starting live video. Repeated talkback turns keep the same packet sequence within a session.

#### Devices and settings

- HomeGraph waits at least a minute before retrying temporary settings failures for cameras, doorbells, Nest Protect and Nest × Yale locks. It stops requesting unsupported or denied pages until the device is replaced or the account reconnects.
- HomeGraph now recognises additional model codes for third- and fourth-generation Nest Learning Thermostats and reports their batteries as rechargeable. [#402](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/issues/402)
- HomeGraph shows **Temperature Sensor (1st gen)** for model `NEST_TEMPERATURE_SENSOR.0`. Other models keep the **Temperature Sensor** name.
- Heat Links retain supported hot water temperature controls regardless of which API discovers them first. Settings honour heating-only overrides. [#358](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/issues/358) [@no1knows](https://github.com/no1knows)
- HomeKit clears a temperature sensor’s link when Google Home reports an unlink, removes the thermostat, or moves either device out of their shared home.
- Eve shows when a Nest Protect alarm is silenced and retains the last known state during incomplete updates.
- Nest × Yale locks report offline status without a Homebridge `StatusFault` warning.
- Blank duration settings, including spaces, use their defaults.

#### Accounts and privacy

- Google Home push keeps its registration through temporary sign-in failures and registers again if Firebase rejects renewal with HTTP 401 or 404.
- Camera streaming uses credentials from the selected account only. Nest session tokens and cookies stay out of the video pipeline.
- Support dumps redact Nest Protect hush keys, Google Home device names, familiar face names and camera hostnames. Stable aliases replace face and mobile device IDs.

Several fixes address [#401](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/issues/401).

## [1.0.0-beta.27] - 2026-12-23

🎄 **Merry Christmas, everyone!** Beta.27 is our final release of 2026. Thanks to everyone who tested a beta, reported a bug or contributed code this year. See you in 2027!

> [!IMPORTANT]
> **Homebridge 2.6.0 or later is required for all devices.** If you use Homebridge 2.4 or 2.5, upgrade Homebridge before installing beta.27.

> [!NOTE]
> HKSV3 is now called **Modern HomeKit cameras (experimental)** in global settings and **Modern HomeKit (experimental)** on individual cameras and doorbells. Existing settings still apply.

### Added

- Thermostats can expose their built-in temperature as a separate sensor with `temperatureSensor`. It keeps the last reported reading while the thermostat continues to follow the active sensor. [#396](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/pull/396) [@mdinic](https://github.com/mdinic)

### Changed

- WebRTC logs a debug message when video resumes after a keyframe request and warns when repeated requests fail to restore video before reconnecting.
- Updated `HomeKitHistory` to v2026.12.23. HAP now saves device history in the background so accessory updates can continue during disk writes. Existing history files need no migration.
- HomeKit now offers the same resolutions and video tiers across Google quality settings. HomeKit may reselect recording settings after upgrading. Low and Optimised cameras may use more bandwidth or processing power.
- Camera settings group video options together and put logging last. **Live video transcoding** is now available only through `ffmpegTranscode` in `config.json`.
- HomeGraph push reuses saved registration details after a restart. [#399](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/discussions/399) [@no1knows](https://github.com/no1knows)
- Duplicate enabled Google Home connections share a session under the first entry’s name when credentials, Device ID, environment and API selection match.
- The Devices tab hides heating-only Heat Links and shows hot water controls when supported or when capabilities are unknown. Saved overrides are preserved. [#358](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/issues/358)

### Fixed

- WebRTC recovers delayed or retransmitted keyframe fragments and waits for the first slice of multi-slice H.264 keyframes. Snapshots and new live views avoid stale frames during recovery.
- Camera prebuffers use local arrival time, and WebRTC corrects gradual audio and video clock drift during long sessions.
- Live views and recordings tolerate system clock changes. Delayed callbacks from a stopped session can no longer interrupt its replacement.
- Modern HomeKit talkback handles RTP extensions and padding and rejects malformed packets.
- Fixed false thermostat faults in Apple Home when Google Home omits the base status. [#397](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/pull/397) [@mdinic](https://github.com/mdinic)
- Isolated FFmpeg test probes to prevent cached capabilities from affecting other tests. The VideoToolbox test now uses the simulated macOS executable name on Windows runners. [#375](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/issues/375) [@no1knows](https://github.com/no1knows)

## [1.0.0-beta.26] - 2026-12-21

> [!IMPORTANT]
> **Experimental HKSV3 requires Homebridge 2.6.0+ with HAP-NodeJS 2.4.0+.** If you’re running a Homebridge 2.6.0 beta, upgrade to the stable release before restarting. Standard HKSV still supports Homebridge 2.4.0.

> [!WARNING]
> **Known HKSV3 issues**
>
> - **Clip sharing** — HKSV3 clips may play in Apple Home but fail to export. Use standard HKSV if you need to share clips.
> - **Missed recordings** — After a restart or interruption, motion can trigger an alert without a clip while HKSV3 rebuilds its four-second buffer.
> - **Clip gaps** — If live audio and video fall more than two seconds behind, skipping ahead to catch up can leave a gap in an HKSV3 clip.

> [!NOTE]
> **Native HEVC** — H.264 fallback is verified. H.265 input from a Nest camera remains unverified.

### Added

- HKSV3 prefers H.265 (HEVC) over WebRTC when FFmpeg can decode it, falls back to H.264 and still re-encodes each tier. Standard HKSV requests only H.264.
- Homebridge debug logs show the HKSV3 live view route, when each encoder tier starts and stops, and completed clip uploads.

### Changed

- Account and camera streaming modules now ship in `dist/accounts/` and `dist/camera/`. The gRPC transport moved to `dist/api/`. No configuration changes are needed.
- Recordings and HKSV3 live views no longer upscale video. Clips may be smaller than HomeKit’s selected resolution.
- On 4:3 cameras, the **Optimised** HKSV3 high tier supports up to 1600×1200 at a target of 1,700 kbps. Software encoding may use more CPU.
- WebRTC requests immediate playback at `QUAD_HIGH` quality. The camera and Google determine the actual resolution.
- Where supported, only debug logs show brief HKSV3 stalls and recoveries. Failures and recording interruptions remain visible.
- With `ffmpegDebug` enabled, skipped video frames are logged as they happen and each output gets one summary when it stops.
- HomeGraph retains camera session summaries and recognises more alarm and event labels. Thermostat support dumps include available hot-water preferences.
- Updated Foyer messages for fan timers and camera viewing requests.

### Fixed

- Fixed an Intel Quick Sync (QSV) startup failure when FFmpeg misidentified the frame rate. Internal RTSP streams now advertise up to 30 fps while preserving variable frame timing.
- Fixed choppy motion in HKSV3 and transcoded H.264 live views when small timestamp variations caused the frame limiter to drop valid frames.
- Fixed blocky software-encoded HKSV3 video and incorrect **Optimised** tier selection on some Protobuf cameras.
- Fixed standard HKSV recording timeouts with audio off and H.264 live view timing errors with passthrough or hardware encoding.
- Fixed a false report of missing Opus packets when the HKSV recording test needed another scheduling turn to finish.
- Camera identity lookup during HKSV3 startup no longer blocks streaming, snapshots, controls or shutdown.
- WebRTC and NexusTalk retry interrupted streams and failed recording buffer starts while needed. Closing an old stream no longer stops its replacement.
- WebRTC requests fresh keyframes during stalls and missing audio packets where supported. Late audio after reconnect no longer ends live view.

## [1.0.0-beta.25] - 2026-12-20

> [!IMPORTANT]
> **The minimum Node.js 22 version is now 22.20.0.** Node.js 24 and 26 remain supported.
>
> Standard HomeKit Secure Video (HKSV) requires Homebridge 2.4 or later. Experimental **HKSV3** requires **Homebridge 2.6.0-beta.27 or later**.

### Added

- The plugin can now buffer HEVC video, extract snapshots and send HEVC to FFmpeg over RTP. Nest cameras still supply H.264.

### Changed

- Enabling HKSV3 turns on **Video hardware acceleration** by default. You can switch it off. Cameras using software encoding share CPU capacity within each Homebridge process.
- HKSV3 uses HomeKit’s standard resolutions and preserves the camera’s frame rate up to 30 fps, or 15 fps for the smallest stream. Lower quality settings can reduce the bitrate. **Restart Homebridge after changing video quality in Nest or Google Home.**
- FFmpeg checks now include H.264 decoding. Only NexusTalk cameras with speakers require `libspeex` for two-way audio and HKSV3.
- Camera setup shows **Two-way audio** when available. Both modes use consistent live view and recording messages. Debug logs distinguish delayed audio writes from gaps in the audio itself.
- Updated HomeKitDevice to `2026.12.20`. The module validates device changes before applying them and completes shutdown even if it cannot save the accessory state.

### Fixed

- **HKSV3** fixes frozen video when starting a remote view on an idle camera. Failed starts release the affected encoder.
- **Standard HKSV** restores beta.23 live resolutions and fixes IPv6 live viewing and two-way audio. H.264 transcoding follows HomeKit’s requested size, bitrate and frame rate limit.
- WebRTC streams can start when H.264 decoder settings arrive in separate packets. Cancelled streams release their ports, and reconnects clear stale callbacks.
- **Motion detection** handles delayed Protobuf updates without repeating events or restarting the cooldown. Expired timers no longer clear newer events. A zero-second cooldown clears motion on the next timer tick.
- Cameras report motion ending only once when they power off and go offline together. HKSV3 respects **Motion Enabled** in logs and history. Standard HKSV avoids false recording errors after motion ends.
- Camera previews use the requested size when possible. Failed snapshots show the offline image without repeated error logs.
- The settings UI detects HKSV3 in custom plugin directories, including Docker installations with a separate Homebridge UI.
- Stream errors identify the cause without exposing private FFmpeg URLs or keys.
- Homebridge now logs when an account recovers from a temporary authorisation failure. Thanks to [@no1knows](https://github.com/no1knows) for [#393](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/pull/393).

## [1.0.0-beta.24] - 2026-12-18

> [!WARNING]
> **Withdrawn from testing.** Remote live video could freeze or fail to start. Please skip this plugin release.

### Added

- **HomeKit Secure Video 3 (experimental)** uses HEVC for live video and recordings on supported cameras, doorbells and floodlights. H.264 remains the default.
  - Requires **Homebridge 2.6.0-beta.24 or later**, a camera microphone and FFmpeg with HEVC and Opus encoders. NexusTalk cameras with speakers also need Speex encoding.
  - Use **version 27 or later** on all home hubs (tvOS or HomePod software) and viewing devices (iOS, iPadOS, macOS, watchOS or tvOS).
  - Enable HKSV3 globally or per camera, then restart Homebridge. Try one camera first. Recording keeps an encoder running continuously, which can increase CPU use and shorten camera battery life.
  - **Known issue** — One previously paired doorbell streamed live video after switching to HKSV3 but only started recording after Homebridge recreated the accessory. Please verify recording after switching modes.
- Camera setup reports hardware acceleration. Debug logs show video formats, local and remote HKSV3 views, recording outcomes and snapshot refusals. Enable **Video processing logging** for redacted FFmpeg commands and session timing.

### Changed

- Cameras now advertise fewer H.264 resolutions to HomeKit and offer all H.264 recording modes at 30 fps. Apple Watch live view retains 320×240 at 15 fps.
- FFmpeg checks H.264 and HEVC hardware encoding independently and uses software encoding when needed and available.
- HKSV3 allows up to 30 seconds for active streams to recover after a connection drops. Closing a view during startup cancels unused encoders.
- The plugin now leaves the local address selected by HAP-NodeJS unchanged during stream setup.

### Fixed

- A failed WebRTC talkback packet no longer leaves Homebridge with an unhandled promise rejection.
- Cameras upgraded from before 0.4.0 now keep their HomeKit operating mode service across restarts, even if recording was previously disabled.
- HKSV3 camera power, status light and night vision changes now reach Nest from either HomeKit operating mode service.
- Prevented “Motion Enabled” and “Contributing Sensors” warnings on previously paired cameras and unnecessary snapshot errors during shutdown.
- HomeKit offers two-way audio only when FFmpeg supports the speaker codec. WebRTC finishes the previous talkback session before starting another.

## [1.0.0-beta.23] - 2026-12-17

### Fixed

- Apple Watch could show “No Response” before a camera or doorbell started streaming. Cameras, doorbells and floodlights now advertise each existing live resolution at 30 fps, plus 320×240 at 15 fps for Apple Watch. Removing the other 15 and 24 fps variants keeps the live video configuration within a single 255-byte TLV8 fragment. Source frame timing and HomeKit Secure Video (HKSV) recording modes are unchanged.
- Number controls in device settings now step from the displayed default or inherited value for camera viewer limits, cooldowns and Heat Link temperatures. Clearing an override restores the inherited value.

### Regression testing requested

Apple Watch live view worked with a first-generation wired Nest Hello during development. Please test other camera and doorbell models, especially portrait doorbells.

- Open live view on Apple Watch, iPhone, Mac and Apple TV, both from a cold start and while another device is already streaming.
- Check that the picture has the correct orientation and aspect ratio, two-way audio works, and new HKSV recordings play back correctly.

If you see a regression, please report the camera model, viewing device and OS version, Homebridge version, and whether the same test worked on beta.22. Remove credentials and stream keys from any logs before sharing.

## [1.0.0-beta.22] - 2026-12-17

### Fixed

- Muting a Nest microphone now keeps requested live and recording audio tracks silent and clears queued microphone audio. Disabling Record Audio in Apple Home still produces video-only recordings.
- Live streams and HomeKit Secure Video recordings now fill audio interruptions with silence on WebRTC and NexusTalk cameras. If the audio clock pauses while video continues, the plugin realigns returning audio without reconnecting the camera.
- HomeGraph cameras and doorbells now recheck Night Vision and status LED brightness when Google sends a device status notification, even when the reported status is unchanged.
- Enabling the status LED in Apple Home now selects Auto instead of Low on cameras, doorbells and floodlight cameras when Homebridge sends a Boolean value.

## [1.0.0-beta.21] - 2026-12-16

### Added

- Completed camera history and dependent doorbell Protobuf definitions, including event payloads, sessions, tracks, snapshots and downloads. History decoding now uses the native schema while preserving detection timestamps and established event labels.
- Added Protobuf rechargeable battery definitions and mapped reported camera charging state and battery level to HomeKit, preserving unknown readings when values are unavailable.
- Expanded existing Protobuf definitions for camera history and settings, thermostat display, fan, equipment and sensor metadata, streaming diagnostics and Wi-Fi telemetry. These schema additions do not add HomeKit controls.
- Added HomeGraph camera Night Vision and status LED reads and writes through the existing HomeKit controls.
- Protobuf support dumps can now decode the Protect wired LED setting.
- Protobuf support dumps can now decode hot water operating state and the bacteria-prevention setting.
- Added internal Protobuf camera rotation reads and writes for 0° and 180°.
- Added Protobuf camera night vision and status LED settings to translated device state and support dumps. Night Vision is available on the existing Camera Operating Mode service: Auto and On read as enabled; HomeKit writes select Auto or Off.
- Restored the camera status LED control: HomeKit enabled selects Auto and disabled selects Low.
- Added internal Protobuf writes for camera night vision (Auto, On, Off) and status LED brightness (Auto, Low, High) when the corresponding setting is reported.

### Changed

- Cameras, doorbells and floodlights now advertise 30, 24 and 15 fps for live video and HKSV at resolutions based on the camera's aspect ratio. Both retain the source frame timing. For 3:4 cameras, HKSV offers native 960×1280 portrait and a padded 1280×720 option. Thanks to [@ZacBytes](https://github.com/ZacBytes) for the 720p24 trial in [#369](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/pull/369). Home hubs must select a new recording configuration after the upgrade.

### Fixed

- Protobuf Observe now excludes nested command and event message types from trait subscriptions. Camera history zone routing uses actual zone IDs rather than colour metadata.
- Corrected Protobuf duration, counter and enum types, clarified activity-zone metadata, and fixed missing imports so each schema can resolve independently.
- HomeGraph preference writes now consistently include client context, including Protect Nightly Promise LED changes.
- Preserve gRPC statuses returned in headers-only responses, so errors such as Not Found and Unauthenticated are reported correctly instead of Unknown.
- Corrected Protobuf floodlight brightness writes and field masks, and distinguished connectivity, trigger and physical light states in decoded data.
- Aligned Protobuf fan capability enums, on/off state wrappers, camera connection parameters and playback timestamp metadata with the decoded Nest schemas. Camera transport selection and detection timestamps are unchanged.
- Corrected Protobuf sound capability and settings labels, including separate smoke and carbon monoxide alarms, while preserving existing event handling.
- HomeGraph now picks up missed thermostat temperature and heating or cooling activity updates during the existing refresh cycle.

## [1.0.0-beta.20] - 2026-12-15

### Changed

- The Foyer schema now describes optional preference parameters. Existing device reads send the same request bytes.
- HomeGraph compares native Google IDs directly. Runtime and settings discovery now distinguish devices from homes using explicit resource metadata. Shared cache keys include the account, API, resource kind and native ID. HomeKit accessory identities are unchanged.
- HomeGraph discovery now reads Nest Temperature Sensor identity from the sensor settings page and includes the Google Home client profile in preference requests. Debug logs identify the device type, page and available gRPC status when technical information requests fail.

### Fixed

- Support dump headings now share redaction numbers with the device and home IDs they represent, making references easier to follow across full dumps and later updates.
- The refresh button now shows an amber dot for account changes or incomplete discovery and a red dot for failures or timeouts. Status updates keep the editor in place on every tab.

## [1.0.0-beta.19] - 2026-12-15

### Changed

- The test loader uses synchronous module hooks where available, removing the Node.js 26 deprecation warning while retaining Node.js 22.13 support.
- With **Use Google Home API (experimental)** enabled, supported Nest thermostats use dedicated commands to switch between Heat, Cool, Auto and Off or adjust a single Heat or Cool target. These commands skip the extra status check.
- When a Google Home device change fails, the plugin reports the reason when available, including timeouts, permission errors and resource limits.

### Fixed

- Protobuf discovery in Homebridge settings now waits for the initial device details before reporting success, avoiding premature incomplete discovery warnings. Thanks to @no1knows for [#379](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/pull/379).
- When the experimental Google Home API revises a motion end time, the plugin extends the cooldown only for the additional motion and no longer logs a new detection. It ignores invalid detection timestamps.
- Cameras and doorbells report motion to HomeKit and log it when enabled even without FFmpeg. Streaming and recording still require FFmpeg.
- If Google limits snapshot requests, the plugin waits one minute before requesting another capture from that camera. It uses the existing image when available.
- WebRTC cameras now allow up to four seconds to assemble a keyframe while video fragments are still arriving. Debug logs report only the first skipped frame while waiting for a replacement keyframe.
- With the experimental Google Home API enabled, room temperature updates no longer undo a mode or target just set in HomeKit or resend the previous target to an external module.
- With the experimental Google Home API enabled, older thermostat readings no longer override newer room temperatures, targets or heating and cooling activity. External cooling now stops when the thermostat reports it is idle.
- External thermostat modules now receive confirmed target changes during heating or cooling even if HomeKit already displays the new target.
- In account settings, **Check connection** becomes available when all required sign-in fields are filled in. It responds to the first click and displays the result without moving the buttons.
- Adding an account using the default connection no longer triggers a false missing-device warning. If a refresh omits a previously discovered home or device, settings keep it listed and show a warning.

## [1.0.0-beta.18] - 2026-12-14

### Changed

- Settings use `/accounts/test` for sign-in checks and `/accounts/discover` to sign in and load homes and devices in one session.
- Discovery updates reuse unchanged home and device tiles, keep their open editors in place, and update layout and Save validation once per inventory refresh.
- Home and device editors now share how they create and remove overrides. Opening a tile still leaves saved settings untouched.
- Settings show homes and their devices as they arrive during streamed discovery. Devices without a known home appear when the account finishes loading.
- Account badges now show a verified connection as soon as sign-in succeeds. Discovery updates keep the account controls in place while homes and devices load.
- Enabling a Weather device also turns on **Weather station** for its home without affecting other devices.
- Refreshed the plugin logo and settings icons.
- Settings now identify saved homes that discovery couldn’t match.

### Fixed

- Account badges and home icons now update immediately.
- Discovery waits for all account checks to finish and avoids false warnings when protobuf and HomeGraph accounts find the same devices.
- HomeGraph discovery and updates continue if Google omits a device from a response. As long as the device stays in the same home, the plugin keeps its last reported state until new data arrives.
- Battery-powered cameras and doorbells, along with rechargeable thermostats, use HomeGraph’s reported charging status when available. Otherwise, the plugin updates its estimate only when the battery level changes.
- The 2020 Nest Thermostat now reports its replaceable AAA batteries as non-rechargeable.
- Nest cameras using NexusTalk can now stream and record through HomeGraph. Thanks to [@no1knows](https://github.com/no1knows) for identifying the Olive token requirement, contributing the original fix in [#380](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/pull/380) and [testing the revised implementation on a live camera](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/pull/380#issuecomment-7669234893).

### Removed

- Removed the internal `/devices/discover` route.

## [1.0.0-beta.17] - 2026-12-12

### Changed

- Select a home or device tile to edit its settings. Tiles replace the selection dropdowns, and **Global defaults** now appears above the device gallery.
- Dimmed artwork identifies disabled accounts, homes and devices. Account badges show the results of connection checks, while home and device tiles reflect inherited settings.
- Tooltips show whether a setting comes from the home, global settings or a built-in default.
- Select **Review setting** to jump to the field blocking Save. Navigation respects your system’s reduced motion preference.
- Use the trash icon to remove an account or override. The **×** closes the editor and keeps your unsaved changes.
- The settings UI loads home and device forms on demand and updates account rows in place as you type. Resizing the window no longer triggers validation.
- Cameras and doorbells now share bundled fallback snapshots to avoid repeated file reads. Thanks to [@no1knows](https://github.com/no1knows) for contributing this in [#378](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/pull/378).
- Camera and doorbell streams reuse fallback video frames, avoiding repeated file reads and H.264 parsing.
- Motion logs now say “detected at” followed by the camera name or location.
- Heat Link model names and fallbacks based on the paired thermostat now use a single lookup table.
- HomeGraph now shares preference requests and identity decoding across thermostats, cameras and Nest Protect devices. It also limits the number of preference items indexed. Read order, retries and refresh behaviour are unchanged.
- Removed the unused public diagnostics method for reading raw HomeGraph preferences.
- Updated [Werift to `0.29.4`](https://github.com/shinyoshiaki/werift-webrtc/releases/tag/v0.29.4) for stricter WebRTC session description validation and DTLS handshake fixes.
- Updated ESLint to `10.17.0`, ESLint Stylistic to `6.1.0`, the TypeScript ESLint parser to `8.75.0`, Prettier to `3.10.2` and `@types/node` to `26.6.12`.

### Fixed

- Adding an account automatically discovers its homes and devices without refreshing other accounts.
- You can refresh homes and devices while editing an account. Renaming the account no longer interrupts discovery.
- **Add home** remains available when discovery finds no homes.
- The UI flags duplicate home names and device serial numbers before saving. Correcting duplicates preserves unfinished edits on the original entry. For duplicates in JSON, the plugin warns at startup and uses the first match.
- Device overrides now match serial numbers with leading or trailing spaces.
- Homes with the same name in one account now share all configured home settings, including device exclusion. Devices without a home ID no longer inherit settings from an unrelated home.
- Weather appears disabled until you enable **Weather station** under **Homes**. Existing device overrides are preserved.
- The UI checks that the Heat Link hot water minimum is below the maximum after rounding to the nearest 0.5°C. Equal or reversed limits in JSON fall back to 30–70°C.
- Invalid boost timestamps no longer make a hot water boost appear active.
- Per-camera FFmpeg settings take precedence over global settings for logging, hardware acceleration and live transcoding, even when explicitly turned off. Unset options still inherit the global settings.
- HomeGraph now reads camera speaker volume during discovery, even when the microphone is disabled. No additional polling is required.
- Turning off HomeGraph Eco Mode restores the mode reported by the thermostat (Off, Heat, Cool or Heat/Cool). Active Eco Mode displays as On even when both temperature limits are disabled.
- A delayed HomeGraph command to deactivate a temperature sensor no longer overrides a newer sensor selection.
- HomeGraph commands that change multiple settings and incoming trait updates stay tied to the original device, home and device type.
- Account sessions no longer start if Homebridge shuts down while device modules are loading.
- Running the test suite no longer overwrites the last coverage report with synthetic results.

## [1.0.0-beta.16] - 2026-12-11

### Fixed

- Stopped Protobuf writes and acknowledgements from crossing retired sessions or device identities.
- Unified accessory setup and active tracking so retries, routing and removal share one record while preserving HomeKit identities.
- Preserved Protobuf camera microphone and talkback capabilities when the microphone is muted.
- Made camera identity reads available during accessory setup so buffering can start before registration completes.
- Rejected conflicting camera identities and limited repeated discovery for missing cameras.
- Retried failed initial Protect settings reads.

### Changed

- Aligned event logging labels across global, home and device settings.
- Gave settings account verification and discovery one session owner, keeping stale-response checks and temporary inventory separate from forms and persistence.
- Centralised device/home override matching and common history/exclusion precedence across device plugins.
- Read HomeGraph device metadata with up to four concurrent requests, allow 30 seconds for large graph responses, and extend UI discovery to 45 seconds. Thanks to [@no1knows](https://github.com/no1knows) for reporting this in [#375](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/issues/375).
- Shared camera HomeGraph lookups and Foyer connections per account, indexing accepted camera IDs once and passing them through Streamer. Thanks to [@no1knows](https://github.com/no1knows) for reporting this in [#375](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/issues/375).

## [1.0.0-beta.15] - 2026-12-10

Thanks to [@no1knows](https://github.com/no1knows) for reporting the camera audio and obsolete controls, thermostat temperature-unit writes, Protect LED writes, and Home/Away and Weather identity issues addressed from [#375](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/issues/375), and for the captures supporting the hot water boost switch fix in [#363](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/issues/363#issuecomment-7495951548).

### Removed

- Removed unsupported camera status LED and night vision controls, including cached characteristics.

### Added

- Added optional hot water event logging, globally or per Heat Link.
- Added per-thermostat `heatLinkSerialNumber` and `heatLinkSoftwareVersion` fallbacks for missing Heat Link metadata.

### Changed

- Unified Home/Away and Weather identity across APIs while retaining existing cached identities. Run Protobuf discovery once before switching legacy accessories to HomeGraph. Homes without a Google Home ID are no longer exposed.
- Aligned Google Home app version metadata across preferences, camera requests and push enrollment.
- Opened account setup automatically when no accounts are configured.
- Centralised thermostat, Protect and camera model names across APIs.

### Fixed

- Separated HKSV Record Audio from the camera microphone; disabling it stops active recordings.
- Fixed protobuf Protect Nightly Promise LED writes while preserving brightness.
- Enabled HomeGraph temperature-unit changes for thermostats and Heat Links.
- Rejected camera WebRTC sessions when Foyer reports a join failure.
- Fixed protobuf camera history decoding to preserve event windows and detection times.
- Standardised Heat Link model names across APIs and discovery.
- Fixed HomeGraph hot water boost switches briefly reversing during start or cancel.

## [1.0.0-beta.14] - 2026-12-07

### Added

- Added HomeGraph discovery and hot water boost controls for wireless paired Heat Links, using their reported physical identity and explicit hot water heating and boost states. Wireless integration still needs live validation; wired units without Heat Link identity remain undiscovered. Thanks to [@no1knows](https://github.com/no1knows) for the captures and live command verification in [#363](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/issues/363#issuecomment-7475505387).
- Added HomeGraph thermostat status updates through push, with a fresh baseline after reconnecting and the existing trait fallback when push is unavailable. Humidity controls now initialise from the thermostat's reported settings; physical humidifier/dehumidifier activity remains unverified.
- Added HomeGraph Protect Nightly Promise reads and writes, reflecting the selected setting in Eve's existing status LED display and refreshing it after relevant push notifications.
- Added optional thermostat event logging that distinguishes HomeKit requests from reported cloud state, without attributing cloud reports to a particular app or user. Home/Away event logging is enabled by default and configurable per home through `homes[].logHomeAwayEvents`.

### Fixed

- Corrected Google Home push registration and recovery across startup, credential refreshes and subscription changes. Registration now uses consistent client metadata, preserves required zero values and retries transient enrollment failures. Enrollment remains in memory and is cleared on logout or shutdown.
- Bounded push enrollment responses, including HTTP error bodies, to 1 MiB and expanded support dump redaction to cover third party device identifiers, names and compound room identifiers.
- Fixed HomeGraph discovery in homes with large third party inventories or Cast entries without Google UUIDs. Thanks to [@no1knows](https://github.com/no1knows) for the diagnostics in [#363](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/issues/363#issuecomment-7466291942).
- Fixed protobuf thermostat humidity readings and controls, including shared targets, enabled/running states and unavailable readings. Thanks to [@CMJM86](https://github.com/CMJM86) for the diagnostics in [#359](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/issues/359#issuecomment-7434174228).
- Preserved device source selections and prevented stale camera history replies or overlapping gRPC keepalive probes from affecting current work. Concurrent camera history reads share pending requests within each API.
- Coalesced push triggered refreshes while retaining changes received during an active read.

### Changed

- Simplified HomeGraph discovery, device baseline reads and push handling, and shared thermostat status validation between reads and pushes.
- Reused the shared HTTP byte limit for protobuf and HomeGraph camera snapshots, retaining early size header rejection and device/credential checks while removing duplicated chunk buffering.
- Simplified discovery and device settings: one menu bar refresh action now serves startup and manual discovery, results appear as accounts finish, and device cards include model and serial details. Global defaults, device selection, manual add actions and explicit overrides are clearer.
- Grouped motion and thermostat logging under **Devices → Global defaults**, with per device **Log events** controls. Thermostat event logging also governs mode and target messages when debug logging is enabled. Unsupported Home/Away history and battery Protect motion controls are hidden.
- Aligned HomeGraph thermostat model names with protobuf, using reported technical model codes and retaining hardware names for unrecognised models. Regional thermostat and Heat Link labels consistently use EU/UK.

### Removed

- Removed retired first and second generation Learning Thermostat resources from discovery and model naming.

## [1.0.0-beta.13] - 2026-12-05

### Added

- Added HomeGraph thermostat humidity controls through Foyer `SetHumidity`, preserving existing target and enabled settings during partial updates. Humidity discovery and live device validation remain pending.
- Added an FFmpeg check in Options using the same version, feature and hardware encoder checks as plugin startup. Hardware acceleration confirmed unavailable is disabled at runtime, preserving saved global and per camera preferences.

### Fixed

- Added missing logs for camera on/off changes received from Nest or Google, including HomeGraph, without repeating unchanged state.
- Fixed WebRTC live views stalling when a camera is off or offline by supplying silent Opus audio alongside local fallback video.
- Restored camera off snapshots and live view status images when a camera is disabled in Google or Nest, preserving Apple Home's selected privacy mode. Camera sources and HKSV recordings stop while unavailable. Accessories cached as Off may need Stream reselected once in Apple Home.
- Removed cached Eve history services when history is disabled, preventing empty services from invalidating the HomeKit configuration after a restart. Thanks to [@MorelloCherry](https://github.com/MorelloCherry) for reporting this in [#359](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/issues/359#issuecomment-7420429154).
- Kept home settings hidden while discovery is loading.
- Prevented spurious validation warnings in untouched manual home and device editors after discovery completes.

### Changed

- Clarified Device history and account API descriptions, and refreshed the dialog header with branding and light and dark mode support.

## [1.0.0-beta.12] - 2026-12-03

### Added

- Added shared source session frame gap, video drop and keyframe request counters to FFmpeg debug summaries, helping distinguish source delivery pauses from individual live view or recording output pauses.
- Camera, doorbell and floodlight snapshots now use recent buffered live/HKSV video when available, falling back to the existing account API. Overlapping requests share acquisition and conversion, with freshness and lifecycle checks; camera state images are preserved. Thanks to [@ZacBytes](https://github.com/ZacBytes) for proposing outstanding request sharing in [#367](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/pull/367).

### Changed

- Replaced raw motion event timing diagnostics with concise debug messages for continued motion; initial detections retain the existing motion event log.
- Updated Werift to `0.29.3`
- Simplified portrait live view resolution calculation while preserving existing live view tiers, camera source sizes, Apple Watch compatibility and HKSV recording sizes.

### Fixed

- Redacted Weave node identifiers from support dumps, including decimal strings reported in `device_info.weaveNodeId`. Thanks to [@no1knows](https://github.com/no1knows) for reporting the gap in [#363](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/issues/363).
- Request a rate limited WebRTC keyframe when a live viewer joins a ready camera stream, reducing the wait for decodable video. Thanks to [@ZacBytes](https://github.com/ZacBytes) for the change in [#368](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/pull/368).
- Deliver distinct doorbell presses once when cooldown is disabled, including overlapping HomeGraph history with reused event identifiers. Thanks to [@ZacBytes](https://github.com/ZacBytes) for the change in [#366](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/pull/366).

## [1.0.0-beta.11] - 2026-12-02

### Changed

- Refined the configuration UI with consistent branding, compact navigation, consistent setting rows and accessible switches across Options and account, home and device editors with shared option names and useful descriptions throughout, more compact device tiles with clearer light mode artwork, and clearer connection feedback, respecting Homebridge's light/dark appearance and native settings window, Close and Save controls.
- Moved home and device inclusion controls into their editor headers, using Enabled/Disabled consistently with Accounts while preserving inherited defaults. User facing descriptions now refer to Apple Home.
- Made account editing consistent with home and device settings: changes remain in the draft when switching or closing editors and are persisted through Homebridge's Save button.
- Simplified shared field rendering and stylesheet overrides, and limited draft staging to one active write and the latest waiting edit, skipping unchanged drafts.

### Fixed

- Kept Save disabled until the draft is valid and fully staged, with retry support for failed staging.
- Retained invalid numeric input across editor redraws and navigation instead of silently restoring the previous value and reenabling Save, with an explicit discard action that preserves other valid edits.
- Locked account setup fields while adding an account so staging cannot discard newer sign in edits; failed staging leaves the checked form available to retry.
- Preserved discovered homes and devices after incomplete refreshes or account failures, and prevented account checks from conflicting with discovery.

## [1.0.0-beta.10] - 2026-12-02

### Changed

- **Breaking change:** Raised the minimum required FFmpeg version from **7.1** to **8.0** for cameras and doorbells. Users with older binaries must upgrade; live streaming, HKSV recording and two way audio are unavailable until a compatible binary is installed. Existing codec requirements are unchanged.
- Updated development dependencies to Homebridge `2.5.1` and globals `17.15.0`, refreshed compatible transitive dependencies and removed the obsolete minimatch override. The minimum supported Homebridge version remains `2.4.0`.
- Replaced the new account type dropdown with compact Google Home, Google (Nest) and Nest tiles using unmodified app icons and wordmark artwork downloaded from official Google sources. Made account, home and device tiles more compact, with four columns in wider windows and settings labels aligned at the bottom of each tile.

### Fixed

- Reduced live view startup delay for H.264 passthrough with Opus source audio by limiting FFmpeg input analysis to 200 ms. Thanks to [@ZacBytes](https://github.com/ZacBytes) for [analysing, testing and proposing the fix](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/pull/365).
- Fixed doorbells appearing as cameras and losing HomeKit ring events. Thanks to [@no1knows](https://github.com/no1knows) for [reporting and diagnosing the regression](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/issues/359#issuecomment-7305113174).
- Cleared cancelled account check indicators after account changes and refreshed verification badges during manual discovery.
- Applying a newly enabled account now checks its connection and discovers devices so its icon reports the verification result.
- Grouped protobuf temperature sensors under their home by resolving their thermostat or structure relationship during discovery.

### Security

- Updated werift to `0.29.2` for DTLS peer authentication fixes and removal of ICE passwords from its debug logs.

## [1.0.0-beta.9] - 2026-12-01

### Changed

- Redesigned settings with Accounts, Homes, Devices and Options tabs, square tiles, compact icon action buttons, website artwork and inline home/device editors that close on tab changes. Added parallel startup discovery, inventory merging after enabled account checks, manual refresh, global defaults and collapsible unmatched overrides. Preserved account priority, inherited settings and discovered tiles when enabling accounts, while improving discovery completion, focus, dialog sizing and controls.

### Fixed

- Fixed Apple Home live negotiation for 3:4 portrait cameras and enabled H.264 High profile for live streaming. Thanks to [@ZacBytes](https://github.com/ZacBytes) for [#362](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/pull/362).

## [1.0.0-beta.8] - 2026-11-30

### Added

- Added a per camera live view limit (`maxStreams`, 1–4), inherited from the global limit when unset or invalid. HKSV recording remains separate.
- Added lightweight home and device discovery for protobuf and HomeGraph without constructing accessories or starting streams, including Weather and Home/Away identities.

### Changed

- Updated the settings UI with inline account editing and connection checks, shared home/device discovery and type specific override controls. Combined credential updates into Edit, added the experimental HomeGraph option for Google Home accounts, clarified inherited exclusions and standardised controls and feedback. Credential fields use ordinary text inputs; manual additions remain available before discovery or if it fails.
- Reused device plugin identification rules for runtime mapping and discovery, preserving partial identities and camera source fallbacks.

### Fixed

- Aligned HomeGraph Weather names with Home/Away and protobuf: city and state when available, otherwise the home name. Accessory identity remains unchanged.
- Restored native device IDs in camera stream diagnostics instead of internal account/source cache keys.

## [1.0.0-beta.7] - 2026-11-30

### Removed

- **Removed automatic migration of old configuration formats.** Accounts must use `accounts[]` and device overrides must use `devices[]`. Top level `nest`/`google` blocks and serial keyed device objects now produce startup warnings; the plugin no longer rewrites `config.json` or creates migration backups. Nest and Google authentication remain supported with the current configuration format.

### Changed

- Consolidated credential validation across account setup, connection checks and runtime authentication.
- Kept HomeGraph push registration in memory, eliminating account specific registration files. Registration is recreated after restart.
- Simplified account startup and device reconciliation while preserving accessory identity and lifecycle ordering.

### Fixed

- Prevented overlapping accounts from mixing device state or removing each other's resources. Account failover preserves existing accessories and updates command routing and camera credentials.
- Scoped home configuration bindings and accessory requests to the correct account, data source and permitted related devices.
- Restricted Google cookie requests to validated destinations, rejected authentication redirects and cancelled authentication requests on timeout or shutdown. Removed signed image URLs and backend authentication details from debug errors.
- Preserved known HomeGraph device traits when a read returns only an error, while retaining the error diagnostic.
- Prevented equivalent HomeGraph online state reports from causing unnecessary updates and empty support dump blocks.
- Included HomeGraph serial and model information in initial discovery.
- Stabilised the batched audio timing regression test against host scheduling delays.

## [1.0.0-beta.6] - 2026-11-29 

### Changed

- Reduced the default camera motion cooldown from 60 to 30 seconds. Explicit per device settings are preserved.
- Updated Werift to `0.29.1`.
- Made protobuf the default connection for Google Home accounts, using Nest scoped OAuth and Nest JWT authentication. HomeGraph remains available as an account level opt in.
- Updated the macOS sign in helper to a universal command line tool for Apple Silicon and Intel Macs, using system browser sign in to obtain a refresh token and device ID. See the separately versioned [helper changelog](tools/macos-sign-in/CHANGELOG.md).
- Separated macOS helper builds, signing, notarization and GitHub Releases from npm plugin publishing.

### Fixed

- Fixed protobuf camera event timestamps when nanoseconds or an ongoing event’s end time are omitted. Added debug timing for accepted motion events and continuations.
- Fixed slow HomeKit responses when starting camera streams. Delayed connection failures now stop only the affected session.
- Restored Eve weather history and configured elevation.

## [1.0.0-beta.5] - 2026-11-28

### Testing

- Test the separately released macOS sign in helper on Apple Silicon and Intel Macs, including password and passkey sign in. Copy the credentials into a Google Home account in the plugin UI, check the connection and confirm HomeGraph device discovery after saving and restarting Homebridge.
- Leave Google Home accounts connected overnight to test token renewal, continued state updates and commands, and recovery after a network interruption. Confirm cameras still stream after renewal and repeated viewing sessions.
- With Werift 0.29.0, test camera and doorbell snapshots, live video, HKSV recordings and two way audio, including repeated start/stop cycles. Check the updated Homebridge UI utilities through account setup, connection checks and reconnecting existing accounts.
- Heat Link development needs device data from supported installations. Please provide the Heat Link model and firmware, associated thermostat model, and redacted `supportDump` output covering discovery, heating and hot water state changes, and boost start/stop where supported. Include what changed in the Nest or Google Home app so the reported fields can be matched to actual behaviour. Review logs before sharing and disable `supportDump` afterwards. Heat Link identity, associations and capabilities still require device validation.

### Added

- Standalone macOS sign in helper for obtaining Google Home credentials to copy into the plugin settings. The helper is released separately; see its [changelog](tools/macos-sign-in/CHANGELOG.md).

### Changed

- Updated Werift to 0.29.0, Homebridge UI utilities to 2.3.1 and ESLint to 10.16.0.
- Simplified account setup with section specific sign in fields, connection checks and review before saving. Existing accounts reconnect from their account cards, and each account type links to its sign in guide.
- Prevent stale companion writes using protobuf field masks and HomeGraph property updates. Preserve thermostat units and retain fan speed when zero is requested. Thanks to [@kats1123](https://github.com/kats1123) for [#360](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/issues/360).

### Fixed

- Remove unsupported weather services and optional characteristics during accessory setup when their readings are unavailable.
- Fix HomeGraph camera streaming by supplying refreshed OAuth credentials and resolving the camera's `DEVICE_…` signalling ID separately from its Google UUID. Include cameras in rooms and the unassigned list when resolving IDs.

## [1.0.0-beta.4] - 2026-11-27

### Breaking Changes

- HomeKit doorbell rings now follow Quiet Time independently of the physical indoor chime. `ignoreIndoorChime` is obsolete and can be removed from configuration.

### Testing

Google Home integration is experimental and requires manually configured SSO credentials. Please test discovery, state changes, controls and recovery after restart or source changes. For cameras and doorbells, also test snapshots, live video, HKSV, two way audio and repeated event notifications. Heat Link capabilities and HomeGraph lock actor, tamper and auto relock details still require device validation.

### Added

- Google Home support for thermostats, temperature sensors, Protects, locks, cameras, doorbells, floodlights and Home/Away accessories, plus weather with current outdoor temperature and conditions.
- Google Home push updates with automatic registration, reconnect and polling fallback.
- Initial Heat Link identity and thermostat association mappings, and hot water boost control through the associated thermostat. Heat Link accessory creation remains gated on verified identity and capabilities.

### Changed

- Restore Node.js 22 support from 22.13.0 through 30 April 2027, alongside Node.js 24 and 26, and enforce the complete minimum version at startup. Homebridge 2.x remains required.
- Confirm account removal in an inline panel matching manual account setup.
- Restyle account settings with consistent Google Home and collapsible Nest sections, empty states and setup controls beside each heading. Keep Google Home setup disabled pending SSO support and label account switches Enabled or Disabled to match their state.
- Retrieve Google Home camera events with one timeline request per camera, limited to four seconds without automatic retries.
- Include HTTP response status and peer shutdown information in gRPC failure diagnostics.
- Update development tooling dependencies.
- Firebase installation requests use the shared Google Home user agent.
- Limit the packaged Foyer schema to APIs and message fields currently used by the plugin.
- Google Home accounts support SSO token renewal and UI connection checks, with a generated session device ID when none is configured.
- Camera motion sensors remain available, with detection driven by received events rather than a motion enabled preference.

### Fixed

- Prevent a completed connection check from being shown on a different Google Home account after removal.
- Preserve Google Home discovery backoff across push status changes and remove blanket automatic Foyer request retries.
- Fix Windows publish validation by making the push registration persistence failure test consistent across platforms.
- Correct HomeGraph device naming, firmware reporting and technical information parsing, including full width punctuation, and improve thermostat and Protect state updates.
- Request fresh Google Home camera snapshots and use the supplied placeholder when no live image reference is available.
- Prevent retained motion and doorbell history from retriggering alerts after cooldown or Quiet Time, and prevent retired camera transports from restarting after migration.
- Apply field map source preferences consistently and preserve accessory identity and routing when a complete API fallback is available.
- Recover stalled gRPC and push connections while preserving commands across ordinary telemetry and unchanged polling reads.
- Deliver accepted trait changes after initial discovery, limit support dumps to changed fields and show native device UUIDs in query errors.

### Security

- Restrict protobuf snapshot downloads to approved HTTPS hosts and matching camera paths, reject redirects and limit downloaded images to 8 MiB.

## [1.0.0-beta.3] - 2026-11-23

### Added

- Add an OAuth ready HomeGraph client for discovery, state polling and supported device commands. Normal device integration remains on protobuf while HomeGraph mappings are developed.

### Changed

- Simplify account settings with an Enabled switch on each card, stable connection status spacing and Save available only when settings change.
- Route device requests through their owning account and data source client, with updated Foyer definitions for Google Home integration.

### Fixed

- Align CI with Node.js 24/26 and Homebridge 2.x, and fix release note validation on Windows.

## [1.0.0-beta.2] - 2026-11-23

### Breaking Changes

This release introduces foundational changes in preparation for Google's announced retirement of the Nest App on **27 January 2027**.

- **Homebridge 1.x support has been dropped.** Homebridge 2.4 or later is now required.
- **Node.js 22 support has been dropped.** Node.js 24 or 26 is now required.
- **The legacy Nest REST device API has been removed.** This includes its device translation maps, polling, fallback discovery and device commands. Both Google and unmigrated Nest accounts now use the Google protobuf API for device discovery, state updates and supported commands.

  Existing account authentication methods remain supported.

These changes are intended to simplify the plugin's architecture, remove its dependency on legacy Nest device APIs and establish a common foundation for future Google Home integration.

### Testing

Please test the following areas in this beta and report any issues, including the affected device model, account login method and relevant logs.

- **Legacy cameras and doorbells:** Verify device discovery, snapshots, live video, HomeKit Secure Video (HKSV) recording and two way audio. Test stopping and restarting streams, reconnecting after network interruptions, and operation following a Homebridge restart. Testing is particularly important for Quartz/NexusTalk devices that have not been migrated to Google Home.

- **New custom Homebridge UI:** Verify Google and Nest account setup, reconnection and connection checks, including failed connection attempts and manually checking excluded accounts. Test saving and reopening account, home and device settings, along with account/device exclusions, Eve History options and general plugin settings. Confirm that existing configuration values are preserved when upgrading and making changes through the new UI.

When reporting issues, please include your Homebridge and Node.js versions, relevant logs and the steps needed to reproduce the problem. Remove any credentials, tokens or personal information before sharing logs.

### Added

- **Custom Homebridge settings UI:** Introduce a dedicated configuration interface for Google and unmigrated Nest accounts, including authentication checks with green success/red failure indicators and manual home/device overrides. The UI does not perform device discovery or initiate device subscriptions.

### Changed

- **Dependency updates:** Update Werift to `0.28.0`, ESLint Stylistic to `6.0.1` and the TypeScript parser to `8.73.0`. Review Werift's changes to ICE nomination, SDP validation and asynchronous DTLS teardown, with additional loopback tests covering negotiation, media, DataChannels and connection cleanup.
- **Test cleanup:** Remove obsolete Nest REST test branches and unused fixtures while retaining REST input rejection tests and coverage for supported authentication, weather, snapshots and legacy cameras.
- **Settings UI layout:** Compact the header and link its tagline to the project website in a new tab. Expand Accounts and Options by default, while keeping Home Settings and Device Settings collapsed.
- **Camera integration:** Share Foyer client initialisation and HomeGraph camera ID resolution between WebRTC and NexusTalk, using common endpoints and transport managed prefetch, lazy retries and cleanup. NexusTalk retains only the resolved ID, pending lookup promise and Foyer client as lookup state, preserving its existing connection lifecycle.
- **Device communication:** Use protobuf Observe for device state updates and commands with both Google and Nest account login methods. HTTP remains in use for authentication, image downloads and weather forecasts.

### Fixed

- **Legacy camera streaming:** Resolve protobuf camera IDs to their original Quartz IDs through an account authenticated HomeGraph lookup before establishing NexusTalk connections. Preserve legacy device IDs, resource routing and existing camera authentication.
- **Legacy camera discovery:** Discover supported Quartz cameras and doorbells through protobuf when `deviceReady` is absent and a NexusTalk host is available. Preserve explicitly unready states, WebRTC readiness checks and existing required field validation.
- **Custom settings UI loading:** Enable the custom UI in the Homebridge plugin schema so the packaged interface opens instead of the default configuration form.
- **Excluded account connection checks:** Display results from manually initiated connection checks for excluded accounts without enabling those accounts for normal plugin operation.
- **Accessory credential ownership:** Update credential ownership when an accessory's protobuf resource ID changes, while preserving its HomeKit accessory UUID and service identities.

## [1.0.0-beta.1] - 2026-11-20

### Changed

- Begin the 1.0.0 beta release series to establish a stable compatibility baseline under Semantic Versioning

## [0.4.5-beta.7] - 2026-11-19

### Added

- Add a shared read/write Active Temperature Sensor characteristic to thermostats and Nest Temperature Sensors for source selection in compatible HomeKit apps and automations
- Normalise camera aspect ratio metadata from Nest REST capabilities and Google protobuf traits

### Changed

- Replace thermostat and temperature sensor StatusActive selection reporting with Active Temperature Sensor, using StatusActive for online availability and StatusFault for faults. Existing automations using StatusActive for selection must be updated
- Dynamically generate live view and HKSV recording resolution choices to match the camera's aspect ratio, capped at 2K for live viewing and 1080p for recording. Retain the Apple Watch compatibility option and use 16:9 when aspect ratio metadata is unavailable or unusable

### Fixed

- Reject FFmpeg builds missing the RTSP/SDP demuxers or input/output protocols required for live streaming, recording and talkback, with warnings identifying each missing capability
- Set the Google RCS control mode with manual sensor selection and reject stale remote deselection that would clear another selected sensor
- Keep HKSV recordings at the resolution selected by HomeKit when the source resolution changes, preserving picture proportions with padding where needed

## [0.4.5-beta.6] - 2026-11-17

### Changed

- Add CI checks for the recommended Homebridge `2.5.0` with Node.js 24 and 26, alongside the supported minimum versions

### Fixed

- Filter WebRTC padding and compact delivered sequence numbers with Werift 0.27 to prevent false video fragment gaps
- Reserve image download time within the Google snapshot deadline and avoid reporting a missing URL when a download fails
- Reconnect WebRTC streams when usable video stops despite continued audio or rejected video packets, allowing the initial keyframe startup window

## [0.4.5-beta.5] - 2026-11-16

### Added

- Add a quiet, bounded account authentication test for future setup interfaces, without starting discovery or background retries
- Debug logging of WebRTC sender report timestamps and calculated A/V clock corrections to investigate live audio and HKSV timing failures

### Changed

- Correct the minimum supported Homebridge 2 version to `2.4.0` and align documentation and CI
- Raise the minimum supported Node.js 22 version to `22.13.0` and test that baseline in CI; Node.js 24 and 26 support remains unchanged
- Update development dependencies Stylistic to `6.0.0`, ESLint to `10.15.0` and prettier-eslint to `17.1.3`

### Deprecated

- Homebridge 1 and Node.js 22 support are deprecated and will be retired together in a plugin release after Node.js 22 reaches end of life on 30 April 2027. Both remain supported for now. Users should plan to upgrade to Homebridge 2 with Node.js 24 or 26

### Fixed

- Prevent replayed or delayed camera history from extending the cooldown or retriggering motion; only newer reported motion restarts or extends it
- Reject WebRTC sender report corrections exceeding ten seconds, preserving the existing RTP timeline and allowing later reports to synchronise instead of permanently separating audio and video

## [0.4.5-beta.4] - 2026-11-14

**Historical validation notes:**

- Add repeated sound/flash alignment checks for Opus to AAC HKSV recordings, including Streamer pre roll, paced delivery and recording cancellation
- Continue checking longer Apple Home recordings for accumulating audio lead; the metadata correction is not yet a confirmed fix for every reported case

### Added

- New project website: [Your Nest devices. At home in Apple Home.](https://n0rt0nthec4t.dev/homebridge-nest-accfactory)

### Changed

- Add trademark attribution to the README disclaimer and clarify the project's independence from Apple and Google
- Declare an explicit zero offset AAC edit and default roll group in the HKSV initialisation header to prevent implicit priming related audio shortening in local Apple fragment export tests; encoded media and timestamps remain unchanged
- Reduce repeated header buffer copies and temporary allocations when preparing HKSV recordings
- Align npm keywords with the project topics and specific Nest device names

### Fixed

- Reject unsafe HKSV initialisation rewrites when fragmented metadata is missing or chunk offset tables already reference media

## [0.4.5-beta.3] - 2026-11-13

**Historical validation notes:**

- Recording audio/video sync remains under investigation; these changes are not yet a confirmed fix for the reported audio drift in Apple Home
- Check recordings with speech or a clear sound matched to visible movement, including near the beginning and end of longer clips

### Added

- Add debug logging of Google OAuth token lifetime and scheduled refresh timing to help investigate authentication expiry

### Changed

- Preserve variable frame rates in HKSV recordings and request keyframes by elapsed time
- Start HKSV pre roll from the retained keyframe at or before the requested start, preserving extra lead in; use the next keyframe if no earlier one remains
- Remove `delay_moov` from HKSV output so FFmpeg can avoid startup MP4 edit lists, as part of testing recording audio/video sync in Apple Home
- Rename the transcoding option to "Enable Live Video Transcoding"; HKSV recordings are always transcoded
- Update werift to `0.27.0`, the TypeScript ESLint parser to `8.72.2`, and Prettier to `3.10.1`

### Fixed

- Prevent timestamp rounding from delaying an HKSV keyframe by a full frame at a fragment boundary
- Exclude late arriving audio that precedes the recording's selected video start
- Prevent a delayed Nest polling authentication failure for an old token from disconnecting an already refreshed account

### Security

- Override development tooling minimatch to `11.0.1` to address CVE-2026-118764

## [0.4.5-beta.2] - 2026-11-09

### Changed

- Update HomeKitDevice to `2026.11.09`

### Removed

- Remove the motion sensor from Protects running 5.x firmware because occupancy reporting is unreliable; existing HomeKit automations using that sensor need updating

### Fixed

- Display weather sunrise and sunset in the home's reported timezone, including daylight saving changes; retain the host timezone when unavailable or invalid
- Anchor the first NexusTalk audio packet to its declared channel start, matching Nest playback when its opening delta is non zero; retain subsequent packet intervals and gaps
- Correct NexusTalk startup video timing for streams beginning with leading B-pictures, which could leave video behind audio by a constant offset
- Correct NexusTalk UDP SSRC and RTP start time protobuf field definitions

Recording audio/video sync still needs verification on physical cameras and in Apple Home recordings.

## [0.4.5-beta.1] - 2026-11-07

**Historical validation notes:**

- Recording A/V sync remains under investigation; reproduce with global `debug` and `ffmpegDebug` enabled and include the recording's `Media timing` and `Media delivery` summaries

### Changed

- Promote the `0.4.5` prerelease from alpha to beta
- Rework the README around setup and everyday use, with simpler language, consistent Apple Home naming and expandable advanced configuration and troubleshooting instructions
- Clarify HomePod chimes, motion detection requirements for HKSV and camera debug logging; distinguish virtual Home/Away and weather accessories from physical devices
- Update the README header with the new Nest Accfactory device family icon and Apple Home tagline; include camera, doorbell and thermostat imagery

## [0.4.5-alpha.14] - 2026-11-07

**Historical validation notes:**

- Add real FFmpeg recording checks for one second AAC/Opus audio gaps, repeated short AAC gaps and timed audio markers through shared prebuffer playback with and without H264 B-frames
- These synthetic checks preserve the timed marker but do not reproduce or resolve the reported recording audio lead; physical camera and HomeKit recording verification remain required

### Changed

- Update HomeKitDevice to `2026.11.06`
- Include video presentation ranges and both tracks' offsets from their shared output clock in `ffmpegDebug` timing summaries, to distinguish A/V clock offsets from delivery pauses

### Fixed

- Remove the short live FFmpeg probing limit that could leave video parameters undetected while waiting for a keyframe, preventing Raspberry Pi hardware encoder startup; retain passthrough timing

## [0.4.5-alpha.13] - 2026-11-06

**Historical validation notes:**

- Retest Nest Cam Indoor live view and HKSV on the reported Raspberry Pi 4 configuration, including hardware encoding, recording prebuffer and A/V sync; synthetic FFmpeg decoding and software recording checks do not verify the physical camera or Pi encoder

### Changed

- Run real FFmpeg media regression tests in pull request and release validation using a pinned Homebridge FFmpeg build
- Require Homebridge 2.5.0 or later within Homebridge 2.x, retaining Homebridge 1.11.4 support
- Require Node.js 22.12.0 or later within Node 22, matching Homebridge 2.5.0; retain Node 24 and 26 support

### Fixed

- Retry Google camera snapshots with one fresh upload after an image URL returns HTTP 400, retaining the original snapshot deadline
- Preserve NexusTalk H264 B-frames through live view and HKSV prebuffer playback, keeping decode order and original presentation timestamps instead of dropping video until the next keyframe [#343](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/issues/343#issuecomment-6667393488)

## [0.4.5-alpha.12] - 2026-11-05

### Changed

- HomeKit mode and unambiguous temperature requests leave Eco and apply normal settings; compound writes stop dependent mode/temperature changes if an earlier transition command fails
- Update Homebridge development dependency and 2.x CI matrix to `2.5.0`, retaining the existing supported Homebridge ranges
- Update werift to `0.26.0`, ESLint to `10.14.0`, and globals to `17.14.0`

### Fixed

- Keep complete HomeKit write callbacks ordered with source updates, preventing Eco mode transitions from leaving Home showing an older thermostat mode
- Report local thermostat temperature/mode conflicts as disallowed requests rather than communication failures
- Show HomeKit Off when Eco is active with both heating and cooling limits disabled, while preserving Eco state and the normal mode for both Nest and Google sources
- Preserve normal target temperatures for disabled Eco heating/cooling limits instead of publishing inactive stored Eco values
- Accept both boolean and numeric camera status LED controls across supported Homebridge versions

## [0.4.5-alpha.11] - 2026-10-30

### Changed

- Update HomeKitDevice from `v2026.10.26` to `v2026.10.29`
- Update development dependencies: `@types/node` to `26.6.6` and `@typescript-eslint/parser` to `8.72.1`
- Simplify Nest and Google setting dispatch while preserving validation, compound writes and source specific targets
- Inline thermostat display unit and child lock handlers; remove unused PIN and camera black image detection scaffolding
- Replace extracted method and rewritten source tests with file backed platform and HAP flows, preserving regression coverage and coverage floors

### Fixed

- Wait for cloud acceptance before acknowledging HomeKit writes or reporting success across locks, floodlights, Heat Links, cameras and thermostats
- Centralise HAP and Matter callback error handling in HomeKitDevice, preserving explicit protocol errors and internal GET/SET behaviour
- Correct Google snapshot freshness checks for decoded timestamps and reused URLs; clear Nest snapshot deadline timers when queries finish
- Quietly skip queries during account reauthorisation and resume after recovery, retaining diagnostics for unexpected failures
- Keep night vision state boolean after accepted writes so consecutive HomeKit toggles reach the camera without waiting for cloud updates

## [0.4.5-alpha.10] - 2026-10-29

**Historical validation notes:**

- Check discovery, controls and snapshots with Google and legacy Nest accounts, including after a token refresh; devices represented by both APIs should keep their selected source and accessory identity
- Check existing wired and battery Protect accessories after restart: wired models without voltage readings should lose the percentage characteristic, retain the same battery service and show the reported battery health
- Enable `supportDump` and restart Homebridge; check that initial Google API device traits appear, including Protect battery and power fields where provided, with large resources split across JSON blocks

### Changed

- Complete self contained Nest and Google API clients with shared session authentication, API owned source resources and connection state, and optional change notifications; keep HomeKit routing in System
- Remove obsolete PCM camera source code and update source tests to cover encoded audio
- Align Eco Observe flow tests with dependency based mapping and verify unrelated temperature updates preserve the reported Eco state
- Separate System's accessory delivery worker from API batch commits and clarify lifecycle, reconciliation and request routing responsibilities

### Fixed

- Log successful thermostat Eco Mode On/Off commands in the normal Homebridge log [#354](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/pull/354) [@jakemike1](https://github.com/jakemike1)
- Ignore stale recording STOP requests so an earlier session cannot stop its replacement
- Preserve camera output deadlines across shared scheduler work and avoid extra 1 ms wakeups for frames already delivered
- Use Google Protect replacement indicators and Nest battery health independently of percentage; clean up cached battery percentages when readings are unavailable while retaining backup battery warnings on wired Protects
- Split large support dumps into bounded JSON blocks so startup Google data is retained; an unsafe resource no longer discards diagnostics for other devices
- Support Eco Mode reads and On/Off commands for Nest REST thermostats, with Off returning to scheduled operation

## [0.4.5-alpha.9] - 2026-10-28

**Historical validation notes:**

- Check startup and device discovery with Google accounts and, where available, legacy Nest accounts; existing accessories should retain their identity without duplicates
- Leave Homebridge running through an account token refresh and check that device updates, controls and camera snapshots continue working; with multiple accounts, check devices from each account
- Change a device setting in HomeKit and confirm it reaches the device, then change it in the Nest/Google app and confirm HomeKit updates; include thermostat mode/setpoints and supported camera, Protect, lock or floodlight controls
- For REST only thermostats, sensors and Heat Links, check discovery, online status, room names, remote sensor selection, setpoints and supported fan, humidity and hot water controls; devices also available through protobuf should keep using Google data without duplicate accessories
- Where supported, change related settings together, such as humidifier enable/target humidity or fan state/duration/speed, and check that one change does not undo another
- Check that weather accessories receive readings after startup and continue refreshing for homes discovered through either API
- Request camera snapshots repeatedly, including while live view or HKSV recording is active; check that images update and an unavailable camera does not leave snapshot requests hanging
- Test repeated live view start/stop, longer viewing sessions, two way audio and playable HKSV recordings on WebRTC and NexusTalk cameras; listen for audio gaps and check recording audio/video sync and WebRTC startup or freezes
- When reporting an issue, include the plugin version, account login type, affected device model, Node.js/FFmpeg versions and host hardware; for streaming issues, enable `ffmpegDebug` and include the per stream summary and timing lines logged when the session closes

### Added

- Expose thermostat Eco Mode On/Off through a custom characteristic for compatible HomeKit apps, scenes and automations; Manual and Automatic Eco report On, with On selecting Manual Eco and Off disabling Eco [#353](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/pull/353) [@jakemike1](https://github.com/jakemike1)

### Changed

- Create self contained Nest REST and Google protobuf API modules with consistent connect/disconnect/get/set interfaces, shared account authentication, and API owned subscriptions, queries, commands and snapshot handling
- Simplify shared device translation, removing repeated resolver logic, dependency array copying and the separate completeness scan while retaining source fallback and partial update behavior
- Simplify Streamer by inlining five small private helpers for buffering, timeline setup, drop counters and scheduler registration, preserving lifecycle ownership and media timing

### Removed

- Remove recurring source audio gap debug messages during background buffering and streaming; per stream timing and delivery summaries remain available with `ffmpegDebug`

### Fixed

- Restore Nest REST fallback for thermostats, temperature sensors and Heat Links not available through protobuf, while preferring complete Google data when both sources represent the device
- Correct WebRTC FIR packet length and media source SSRC so keyframe recovery feedback and its following REMB packet have valid wire boundaries
- Preserve earlier accepted Google trait changes when one request updates multiple settings on the same trait
- Remove all accessories using a deleted resource, including linked Heat Links, while preserving accessories using the other API; handle swarm updates that evict Nest identity before bucket removal
- Retire timed out Google snapshot waiters, discard late refresh replies and abort image fetches at the overall request deadline

## [0.4.5-alpha.8] - 2026-10-26

**Historical validation notes:**

- Listen for crackling or regular audio pauses during longer live views on both WebRTC and NexusTalk cameras
- Check WebRTC startup time and any video freezes after playback begins
- Check HKSV audio/video sync, especially on NexusTalk cameras, using visible actions with clear sounds; report whether audio leads or trails and whether the offset grows
- WebRTC startup/video pauses and NexusTalk recording sync remain under investigation. Initial short live view tests show continuous audio timing, but do not establish that all audio issues are resolved
- When reporting an issue, include the camera model, plugin version and host hardware. Enable `ffmpegDebug`, reproduce the issue, then include the per stream summary, timing and delivery lines logged when the live view or recording closes; `supportDump` is not required

### Changed

- Move media diagnostics from `supportDump` to FFmpeg debugging, with concise per stream close summaries including audio clock/sample timing and process outcomes instead of the long streaming dump and routine FFmpeg stderr output

- Update HomeKitDevice to `2026.10.26`, adding custom service definitions, identity checks, and primary/hidden setup options; nest history configuration under `history` and migrate device plugins to the new service options

- Include fragment arrival timing, assembly deadline and forced teardown in incomplete WebRTC keyframe debug logs

### Fixed

- Keep progressing WebRTC keyframes within bounded assembly limits, recover promptly at a valid newer keyframe, and suppress dependent video frames after keyframe loss
- Allow 150 ms for WebRTC audio packet reordering to reduce avoidable gaps from delayed packets while preserving source timestamps and bounded buffering

## [0.4.5-alpha.7] - 2026-10-25

### Added

- Add a read only, locally formatted Replace By Date characteristic to Nest Protect's primary smoke service, refreshed with device updates and showing `Unavailable` when the date is missing or invalid

### Changed

- Generate plugin owned custom HomeKit UUIDs with UUID v5 using a permanent project namespace and stable type identifiers
- Update HomeKitDevice to `2026.10.25`, supporting custom characteristic definitions through its existing API while preserving existing UUIDs and cached instances

## [0.4.5-alpha.6] - 2026-10-25

### Changed

- Update the WebRTC library to werift `0.25.2`
- Use a consistent redaction marker in FFmpeg command diagnostics and support dumps
- Simplify FFmpeg process connections for RTP streaming and talkback, and remove unused capability discovery data

### Fixed

- Fix Node.js 26 release validation for shared talkback streams and stabilize time sensitive Eve configuration tests
- Set live view AAC-ELD audio to HomeKit's required 480 sample blocks instead of the encoder's 512 sample default
- Replay recording prebuffer audio and video in source time order, excluding audio before the recording's first video keyframe

## [0.4.5-alpha.5] - 2026-10-24

### Changed

- Rework the camera pipeline around bounded audio/video retention and independently owned live view and recording outputs, keeping WebRTC and NexusTalk as separate source transports
- Retain H264 NAL data and decoder configuration once across viewers, removing repeated access unit construction and parsing
- Normalise compressed audio once before sharing it with live views and recordings, retaining source timing and receiver specific packet limits
- Move FFmpeg command construction and bounded MP4 fragment reading out of Camera, preserving HomeKit recording and A/V timing requirements

### Fixed

- Preserve exact NexusTalk sample clock intervals by accumulating integer source ticks, avoiding periodic one sample RTP timestamp errors
- Sample startup video timing before reporting inferred FPS, avoiding misleading low WebRTC frame rate logs
- Display startup OS, CPU, memory and Node.js diagnostics when configuration debug logging is enabled
- Prevent a blocked viewer from pinning the shared retention window and starving other live views or recordings
- Give each output its own delivery budget and isolate receiver failures from other active outputs
- Keep retained keyframes paired with their original SPS/PPS, including NexusTalk configuration changes, and preserve RTP clock continuity when source sessions restart
- Preserve all decoder parameter sets in offline, disabled and migration fallback video
- Release cancelled or replaced outputs by exact owner, including their FFmpeg processes and talkback routing

### Security

- Redact HomeKit SRTP key material from FFmpeg command diagnostics

## [0.4.5-alpha.4] - 2026-10-24

### Changed

- Consolidate live view talkback routing into the RTP output lifecycle and share UDP port allocation across camera sessions and FFmpeg

- Improve release validation and recovery after interrupted publishing
- Update dependencies to their latest compatible versions
- Remove unused decoded PCM input support from the camera RTP output
- Simplify WebRTC audio reordering to one bounded queue, preserving packet ordering and release deadlines
- Simplify output statistics updates while preserving support dump measurements and log throttling

### Fixed

- Fix Windows validation failures in coverage reporting, device module paths and platform specific tests

- Reset audio gap diagnostics between camera sessions so idle time is not reported as a playback stall
- Preserve NexusTalk's reported audio/video start offsets instead of limiting them to 250 ms
- Preserve source presentation times through streaming instead of repairing each track with estimated frame durations
- Synchronise WebRTC audio/video using paired RTCP sender reports when available, retaining fractional RTP timing
- Preserve recording A/V alignment when audio starts later than video, preventing audio from playing several seconds ahead in HKSV clips

## [0.4.5-alpha.3] - 2026-10-23

### Changed

- Limit live view FFmpeg input analysis to 500 ms of media to reduce probing delay after usable camera media arrives
- Simplify Streamer to fixed 300 ms A/V playout buffering and bounded HKSV prebuffer delivery, removing adaptive catch up and separate audio/video burst policies
- Remove audio timestamp compensation inherited from raw pipe inputs in live views and HKSV recordings, retaining RTP timing and the required audio format conversion
- Simplify WebRTC video reassembly around complete timestamp groups, retaining fragment validation, decoder recovery and existing incomplete frame timeouts

### Fixed

- Anchor playout to the newest enabled media track when the first WebRTC keyframe completes after audio has already advanced, avoiding extra startup buffering
- Release WebRTC audio when its reorder hold expires without waiting for another packet, and report connection timing only after ICE connects
- Resume Google state updates after credential refresh and cancel pending retries from the previous Observe stream [#352](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/pull/352) [@jakemike1](https://github.com/jakemike1)

### Security

- Restrict the local RTSP endpoint to its random resource URL, bound receiver admission time and pending connections, and reject invalid clients without retiring the camera output

## [0.4.5-alpha.2] - 2026-10-21

**Historical validation notes:**

- Automated coverage includes RTP timing, slow keyframes, snapshots, concurrent outputs and real FFmpeg live copy/HKSV output
- Further local testing is needed for long live views, reconnects and HKSV recording A/V sync; recording sync remains under investigation
- Automatic Eco requests are covered by command routing tests but have not been verified on a physical thermostat

### Added

- Thermostat Eco state and per device commands using `off`, `manual` and `auto`, with `unknown` for unavailable state [#350](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/pull/350) [@jakemike1](https://github.com/jakemike1)

### Changed

- Use fixed live/recording delivery pacing while preserving RTP timestamps, prebuffer catch up and backpressure handling
- Reduce camera packet copying, jitter queue rebuilding and repeated frame bookkeeping; report shared TCP queue usage in support dumps
- Reuse FFmpeg capability discovery across cameras using the same unchanged binary, avoiding repeated startup probes

### Fixed

- Prevent live view startup failures when the first audio/video frames arrive out of timestamp order or playback starts during a scheduler tick
- Accept complete, valid WebRTC keyframes after slow delivery while retaining incomplete frame expiry and decoder safety checks
- Wait for newer Google snapshot updates before falling back to the last available image, and remove repetitive fallback logging
- Reject invalid or unsupported device settings instead of reporting successful writes for values never sent to the device

## [0.4.5-alpha.1] - 2026-10-20

**Historical validation notes:**

- Initial local live view testing is positive for both WebRTC and NexusTalk; automated FFmpeg tests cover source timing and playable fragmented MP4 output
- Further device testing is needed for HKSV prebuffer contents, longer recordings, concurrent viewing, reconnects and hardware encoders; a fix for VFR related HKSV TIMEOUT cancellations is not yet established

### Changed

- Replace separate raw video/audio inputs to FFmpeg with timestamped RTP over a local RTSP connection for WebRTC and NexusTalk live streams and HomeKit Secure Video recordings
- Preserve source audio/video timing through the FFmpeg input, including variable frame rate changes and playback of buffered footage
- Pass WebRTC audio to FFmpeg as native Opus instead of decoding it to PCM in the plugin
- Remove the `@evan/opus` dependency; FFmpeg now handles the required Opus decoding
- Read NexusTalk AAC settings from the incoming audio headers and carry the audio alongside video through the same RTP connection
- Remove the raw pipe output backend; Streamer now manages an independent RTP output for each viewer or recording, sharing source buffering while retaining prebuffer playback, pacing, decoder startup and session cleanup
- Normalise incoming media once in StreamTransport before Streamer retains and schedules it, removing duplicate codec, timestamp and sequence fallback handling
- Track preparing and active stream outputs in one registry, sharing setup promises and retaining exact ownership through cancellation, replacement and shutdown
- Consolidate pending and running HKSV recording ownership into one registry, preserving cancellation and exact process generator ownership
- Define shared encoder tuning in FFmpeg while retaining separate live stream and recording output settings
- Simplify Streamer playback policy access and state commits while retaining per output pacing and local playback state until each processing tick completes

Live video still follows the configured copy/transcoding setting. HKSV continues to encode H264 and AAC-LC using HomeKit's recording settings.

### Fixed

- Preserve fractional source timestamps and recovery intervals until RTP clock conversion, keeping AAC sample spacing and fractional video frame rates accurate

## [0.4.4-beta.10] - 2026-10-19

### Changed

- Move HomeKit return audio RTP/RTCP socket routing into the camera Talkback module, preserving packet forwarding and FFmpeg process ownership

- Group camera streaming, transport, codec and FFmpeg modules under `plugins/camera/`, retaining the camera plugin entry point and existing media behaviour
- Replace `rimraf` and `copyfiles` with native Node.js clean and build scripts
- Consolidate FFmpeg process control into `start()`, exact process handles and terminal instance shutdown; attach media pipes at startup and publish lifecycle notifications through EventEmitter
- Track retained media payload bytes in MediaTimeline statistics without changing buffering or output behaviour
- Consolidate H264 byte parsing and RTP payload reconstruction in the shared H264 module, preserving WebRTC receive behaviour

### Fixed

- Fix a regression introduced by a protobuf library update that caused NexusTalk to reconnect when talking stopped, restoring explicit end of talk payload and SPEEX codec fields
- Ignore delayed WebRTC stream extension failures from retired sessions so they cannot close replacement streams
- Keep retired HKSV generators tied to their original FFmpeg process when session keys are reused
- Release failed recording input setups automatically and prevent delayed process completion from stopping replacement recordings
- Avoid repeated forced FFmpeg termination signals and bound binary capability probes with timeouts
- Include retained FFmpeg diagnostics when talkback stops unexpectedly, including exits with code zero
- Keep the HomeKit talkback receiver waiting while the microphone is idle instead of timing out and closing live view

## [0.4.4-beta.9] - 2026-10-18

### Changed

- Updated HomeKitDevice to `2026.10.18`, HomeKitHistory to `2026.10.18`, fetchWrapper to `2026.10.17`, `eslint` to `10.13.0`, and `werift` to `0.25.1`
- Expand device, cloud to HomeKit and streaming regression tests; measure every source module and enforce per module coverage floors during checks and publishing

### Fixed

- Run accessory and platform tests with the HAP dependency supplied by either Homebridge 1.x or 2.x

- Keep thermostat humidity state reads consistent with published Inactive updates when humidification and dehumidification are off

- Ignore track and RTP callbacks from retired WebRTC peers so replacement sessions keep their own audio and decoder state

- Settle pending NexusTalk connection attempts when the socket closes before the TLS handshake

- Prevent late WebRTC talkback START responses from sending old audio or deferred STOP requests into replacement sessions

- Preserve NexusTalk Google authentication mode across partial identity or host updates without new credentials

- Preserve WebRTC media readiness when ICE connection events arrive after the first decodable keyframe

- Prevent late WebRTC device lookup and SDP completion from reopening stopped streams or installing duplicate timers on replacement sessions
- Honour full Nest data refreshes after topology changes instead of overwriting them with incremental subscriptions
- Reauthorise Google accounts when Observe reports expired credentials, and prevent retired Observe transports from publishing stale data, removing accessories, restarting loops or invalidating refreshed credentials

- Treat the default NexusTalk playback end reason as a normal stop instead of reconnecting as though playback failed

- Allow WebRTC sources to reopen after a requested close while live or recording outputs remain attached
- Restore `.js` fallback when a thermostat external control module is configured without a file extension
- Respect live and recording output backpressure across scheduler ticks so blocked pipes do not keep accumulating media
- Reflect thermostat Off changes from the Nest app in HomeKit while retaining heating and cooling capabilities
- Prevent failed Nest REST and Google commands from committing requested device values; reject SET requests when the connection or Google command transport is unavailable
- Return asynchronous thermostat setter results to HomeKit so command failures reach its error handling
- Refresh camera, doorbell and floodlight credentials only from the account owning their selected Nest/Google resource
- Discover Home/Away, thermostats, Heat Links, Protects, locks and camera family accessories from cached fields when required data or parent resources arrive separately
- Initialise thermostat and Heat Link characteristic values within their device ranges without changing shared HAP defaults for other accessories

## [0.4.4-beta.8] - 2026-10-16

### Changed

- Stop requesting retired thermostat, sensor and Heat Link REST buckets and ignore unrequested REST updates
- Removed Nest REST API support for thermostats, temperature sensors and Heat Links; these devices now require the Google API
- Log Home/Away state changes as Home or Away
- Weather accessories now use protobuf structure discovery only, preserving existing serial identities and retaining Nest REST forecast polling
- Home/Away accessories now use protobuf structure data only; REST only connections no longer provide Home/Away updates
- Preserve Home/Away occupancy until a recognised protobuf structure mode is available
- Moved Nest/Google API support dump formatting and redaction into `supportdump.js`
- Exclude shared submodules from `npm run format`, while retaining their lint and test coverage
- Flatten project tests into `test/` and update test and coverage discovery
- Use the `globals` development dependency for ESLint's Node.js ES module globals

### Fixed

- Refresh temperature sensor active status when its associated thermostat changes sensor selection
- Initialise weather accessories when protobuf identity, location and forecast data arrive separately, and retain identity on weather only updates
- Retain Home/Away identity on protobuf mode only updates so HomeKit receives occupancy changes
- Keep known protobuf structure mode, reason and actor method enums readable in support dumps while retaining identifier redaction

### Security

- Redact credentials and personal details from API support dumps, retain consistent aliases for device/home references, and bound diagnostic collection and output

## [0.4.4-beta.7] - 2026-10-14

### Changed

- Updated `protobufjs` to 8.8.1, `werift` to 0.25.0, `@types/node` to 26.6.5, `@typescript-eslint/parser` to 8.71.2, and `prettier` to 3.9.10
- Moved five minute weather polling into the backend so network requests run outside the accessory lifecycle queue; weather readings continue to arrive through UPDATE messages

- Added the per device `ignoreIndoorChime` option (default `false`) to allow HomeKit doorbell notifications when the physical indoor chime is disabled
- HomeKit rings continue to respect the indoor chime setting by default; Quiet Time suppresses rings regardless of `ignoreIndoorChime`
- Removed the optional `chimeSwitch` and its cached HomeKit service; configure the physical chime and Quiet Time in Nest/Google Home and remove `chimeSwitch` from the device configuration
- Centralised validated FFmpeg encoder settings in one configuration and separated hardware discovery from validation and caching; retained the existing capability getters and feature flags
- Await external thermostat controls in order before completing device updates; removed the separate Daikin command queue

### Fixed

- Restored camera event and weather polling after the HomeKitDevice queue update, allowing timer hooks to read and publish device state
- Aligned Quiet Time handling in the Nest API with the Google API
- Require a bounded H264 encoding check before selecting hardware acceleration, reuse validation across cameras, and retain software encoding when hardware validation fails
- Apply encoder specific device setup, pixel formats and presets consistently to live streaming and HKSV recording
- Preserve the automatic humidifier/dehumidifier mode when both capabilities are available, including subsequent capability updates
- Keep external Daikin destinations, logging and command state independent for each thermostat
- Preserve Daikin accepted settings after failed commands and allow fan or dehumidifier operation to be switched off
- Apply default options when the configuration options container is null or an invalid type
- Preserve configuration file permissions during legacy migration and restrict backup access to the owner before writing credentials
- Prevent rejected Nest updates from overwriting Google selected accessory state and command routing, while retaining camera source fallback
- Default to two simultaneous live viewers per camera; honour integer `maxStreams` counts from one to four consistently with the Homebridge UI, independently of HKSV recording
- Exclude history tests and lint configuration from the packaged runtime, keep test discovery independent of generated files, and report measured and omitted production modules alongside coverage percentages

## [0.4.4-beta.6] - 2026-10-05

### Changed

- Updated the `HomeKitDevice` submodule from code version `2026.09.17` to `2026.10.05`,
- Updated dependencies: `chalk` to `6.0.1`, `@types/node` to `26.6.4`, `@typescript-eslint/parser` to `8.71.0`, and `eslint` to `10.12.0`
- Updated transitive `brace-expansion` dependencies to resolve reported denial of service vulnerabilities in development tools
- Reused the parsed FFmpeg encoder list for hardware detection, removing one synchronous probe per FFmpeg instance
- Added explicit FFmpeg session states and `STARTED`, `STATE_CHANGED`, and `COMPLETE` events, bounded diagnostics, and capability queries; shutdown can now be awaited and escalates graceful termination to `SIGKILL` after a two second grace period by default
- Kept stopping and replaced FFmpeg processes tracked until closure so camera teardown can await every process
- Reduced Nest camera activity polling to one request attempt because the next two second poll already provides a retry
- Normalised Google camera event types to the lowercase, hyphenated names used by the Nest REST API, including vehicle and package events

### Fixed

- Preserved working FFmpeg sessions when replacement startup fails and prevented rejected signals from arming forced termination
- Kept expected FFmpeg `EPIPE` errors silent while retaining and reporting other pipe errors
- Made DRM metadata probing tolerate missing or inaccessible directories and aligned minimum muxer checks with capability aliases
- Routed FFmpeg startup failures and unexpected live/talkback completion through camera cleanup, while preventing requested stops or stale sessions from tearing down replacements
- Applied existing Google Observe retry backoff to resolved gRPC failures instead of restarting every second
- Released retained WebRTC gRPC connections during full camera teardown while preserving reuse across normal stream stops and reconnects
- Ensured failed gRPC requests release their HTTP/2 stream and timeout without closing the shared connection
- Prevented overlapping Google camera snapshot requests from replacing or removing each other's update waiters
- Prevented a pending camera live stream START from launching FFmpeg after its session was stopped or replaced during source startup
- Fixed gRPC responses being rejected when an incoming chunk required more than one buffer doubling, despite remaining within the configured size limit
- Added an RTCP watchdog for camera and doorbell live streams so sessions are stopped and cleaned up when HomeKit stops sending feedback, even if no STOP request arrives
- Reused existing `HomeKitDevice` timers, allowing 30 seconds for initial feedback and then twice the requested RTCP interval (with a 10 second minimum) between reports
- Silenced expected Nest camera activity timeout messages while retaining debug logging for authentication, HTTP, and malformed response failures
- Awaited device updates and removals so asynchronous camera lifecycle work completes before processing continues
- Corrected Google protobuf timestamps for fan and hot water timer deadlines and derived their seconds and nanoseconds from one millisecond value

## [0.4.4-beta.5] - 2026-09-24

### Changed

- Updated the `fetchWrapper` submodule from code version `2026.09.17` to `2026.09.21`, adding public `GET` and `POST` method constants and keeping retry tracking internal so caller options remain unchanged
- Updated the `HomeKitDevice` submodule from code version `2026.09.12` to `2026.09.17`, adding the `addMatterCluster()` helper for configuring Matter cluster state and command handlers before accessory registration
- Updated Nest API requests to use the new `fetchWrapper.GET` and `fetchWrapper.POST` method constants

### Fixed

- Correctly distinguished standalone `NeonQuartz` Nest Cam battery devices from floodlight cameras by checking for their related `Aziz` floodlight resource

## [0.4.4-beta.4] - 2026-09-17

### Changed

- Updated the `HomeKitDevice` submodule from code version `2026.08.18` to `2026.09.12`, preserving existing HAP behaviour while preparing the shared accessory lifecycle for optional Homebridge Matter support
- Updated device creation to use the new `HomeKitDevice.add()` options object for the HAP accessory name, category, and Eve history setting
- Moved the shared HTTP request helper into the dedicated `fetchWrapper` submodule and reused it for Nest and Daikin requests
- Updated development dependencies: `@types/node` to `26.5.0` and `@typescript-eslint/parser` to `8.70.0`

### Fixed

- Restored camera off/on control through the Home app recording mode setting when a camera had been switched off in the Nest app, by representing the remotely reversible Nest state with `HomeKitCameraActive` instead of `ManuallyDisabled` [#345](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/issues/345) [@go-faustino](https://github.com/go-faustino)
- Prevented intermittent Raspberry Pi 4 HKSV recording timeouts by increasing the V4L2 encoder capture buffer count for hardware accelerated recordings [#344](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/issues/344) [@pace8](https://github.com/pace8)

## [0.4.4-beta.3] - 2026-09-08

### Changed

**Compatibility changes:**

- Raised the minimum supported FFmpeg version from **6.1** to **7.1**
- Camera and doorbell users running FFmpeg 6.x or 7.0 must upgrade to **7.1 or newer**; live streaming and HKSV recording are unavailable when the installed binary does not meet the minimum requirements
- FFmpeg 8.x and newer remain permitted; the required `libx264`, `libfdk_aac`, `libspeex`, and `libopus` codec checks still apply

### Fixed

- Delayed the HKSV MP4 initialisation header for all encoders, allowing FFmpeg to populate decoder configuration supplied with the first encoded packets [@pace8](https://github.com/pace8)
- Prevented Raspberry Pi graphics nodes from incorrectly qualifying NVENC, QSV or VAAPI ahead of the Pi V4L2 encoder [@pace8](https://github.com/pace8)
- Updated live and HKSV transcoding arguments for `h264_v4l2m2m` to use numeric H264 profiles, omit the unsupported level control, and explicitly disable B-frames [@pace8](https://github.com/pace8)

## [0.4.4-beta.2] - 2026-09-05

### Changed

- Updated `protobufjs` from `8.7.2` to `8.8.0`
- Updated development dependencies: `@types/node` to `26.4.1`, `@typescript-eslint/parser` to `8.69.0`, `eslint` to `10.10.0`, and `prettier-eslint` to `17.1.2`

### Fixed

- Detect Raspberry Pi hardware H264 encoders by their sysfs device name and read/write access instead of requiring `/dev/video0`, without additional FFmpeg invocations [@pace8](https://github.com/pace8)

## [0.4.4-beta.1] - 2026-08-20

### Changed

- Updated the `HomeKitDevice` submodule from code version `2026.05.26` to `2026.08.18`
- Updated the supported Homebridge v2 range from `^2.3.1` to `^2.4.0`
- Added Node.js 26 beta support when running Homebridge 2.4.0 or later; Homebridge 1.x remains supported on Node.js 22 and 24
- Updated `@typescript-eslint/parser` development dependency version from `8.66.0` to `8.67.0`

- `webrtc.js`
  - Reduced connection latency by overlapping the camera view intent request with local WebRTC offer and ICE candidate gathering
  - Sent the completed local SDP, including gathered ICE candidates, when joining the Google camera stream
  - Requested a keyframe immediately after learning the incoming video SSRC instead of waiting for jitter release or the retry timer
  - Added FIR and 4 Mbps REMB feedback to the bounded keyframe request path to improve decoder ready stream startup
  - Preserved later RTP timestamp groups after an incomplete keyframe so one damaged IDR does not unnecessarily create a prolonged video gap
  - Simplified fragmented H264 recovery and removed redundant per packet playback state validation while retaining recovery diagnostics

- `streamer.js`, `streamtransport.js`
  - Reduced output scheduling work by caching unconsumed media candidates between drain loop iterations
  - Normalised output policy defaults once at output creation instead of repeatedly validating them during media draining
  - Allocated and updated detailed output diagnostics only when support dumps are enabled
  - Added an in order fast path for timestamp grouped RTP packets while retaining sorting and gap recovery for reordered packets

- Added native Node.js regression tests for H264, media timelines, ring buffers, stream transport jitter ordering, translation, and utility helpers
- Added test, coverage, and combined validation scripts and a continuous integration workflow for supported Node.js versions

## [0.4.3-beta.4] - 2026-08-10

### Changed

- `HomeKitHistory`
  - Added compatibility with the minimal file storage included in HAP-NodeJS 2.2.0 and Homebridge 2.3.0
  - Replaced removed `setItem()` calls with the supported synchronous `setItemSync()` API
  - Kept existing history filenames and the on disk data format unchanged, so saved Eve history remains compatible

- Updated the supported Homebridge v2 range from `^2.2.1` to `^2.3.0`
- Updated `protobufjs` dependency version from `8.7.1` to `8.7.2`
- Updated `werift` dependency version from `0.24.2` to `0.24.3`

## [0.4.3-beta.3] - 2026-08-04

### Changed

- `webrtc.js`
  - Replaced the fixed 140KB keyframe limit with a bounded 2MiB–4MiB allowance that adapts to the source resolution and bitrate
  - Increased the bounded video RTP reorder capacity to support fragmented high resolution keyframes
  - Added Werift transport diagnostics for ICE/DTLS state, candidate pair details, round trip time, consent status, packet loss, jitter, NACKs, PLIs, and transferred bytes
  - Preserved the final Werift statistics snapshot before peer connection teardown for reconnect and support diagnostics

- `streamtransport.js`
  - Improved timestamp grouped video jitter performance with indexed timestamp and RTP sequence lookups
  - Replaced repeated per packet queue scans and packet recounting with incremental bounded jitter bookkeeping
  - Deferred grouped jitter sorting and queue rebuilding until frame release instead of performing it for every RTP fragment

- `streamer.js`, `nexustalk.js`, `webrtc.js`
  - Passed H264 SPS/PPS presence and cached codec configuration from transport assembly into Streamer
  - Removed unused retained IDR copies and avoided repeated keyframe scans when preparing decoder safe output
  - Included Werift statistics in camera support dumps

- Updated `chalk` dependency version from `5.6.2` to `6.0.0`
- Updated `werift` dependency version from `0.23.0` to `0.24.3`, removing the legacy `werift-ice` and `ip` dependency chain

## [0.4.3-beta.1] - 2026-05-28

### Changed

- `utils.js`
  - Improved shared device description building so location names already present in a device label are not duplicated in the HomeKit display name

- `plugins/camera.js`
  - Renamed internal streaming backend registry terminology from `STREAMERS` to `TRANSPORTS` to better reflect the Streamer/transport split

## [0.4.3-alpha.7] - 2026-05-20

### Changed

- `webrtc.js`
  - Updated WebRTC video and audio timestamp mapping to use previous accepted RTP timestamps instead of fixed RTP base timestamps
  - Improved handling of RTP timestamp wrap and long running WebRTC sessions to reduce timing drift and frame rejection
  - Minor cleanup to internal WebRTC timing logic and comments

- Updated `protobufjs` dependency version from `8.2.0` to `8.4.0`

### Fixed

- `webrtc.js`
  - Fixed WebRTC streams becoming unstable or stalling after RTP timestamp changes or long running sessions
  - Fixed stale RTP timing state causing valid WebRTC media frames to be incorrectly dropped after reconnects or RTP timestamp wrap

## [0.4.3-alpha.6] - 2026-05-19

### Changed

- `streamtransport.js`
  - Added shared RTP jitter buffer helpers for sequence ordered packets and timestamp grouped access units
  - Added shared media recovery helpers for tracking unstable and recovering packetised media streams
  - Centralised transport media metadata, delivery statistics, bitrate estimation, and duplicate close protection in the base transport layer
  - Centralised H264 SPS metadata learning in `emitMedia()` so WebRTC and NexusTalk no longer duplicate resolution parsing
  - Centralised H264 Annex-B access unit assembly and cached SPS/PPS keyframe prepending for shared transport use

- `h264.js`
  - Moved H264 NAL parsing, Annex-B wrapping, and SPS metadata parsing into a shared utility module
  - Improved SPS parsing robustness to better handle truncated or malformed bitstreams

- `rtph264.js`
  - Added shared RTP H264 packet helpers for payload inspection, timestamp group completion, and FU-A fragmented NAL reconstruction
  - Centralised FU-A sequence continuity and timestamp validation for WebRTC H264 media handling
  - Added shared fragmented access unit recovery helpers to improve handling of incomplete or interrupted RTP video payloads

- `webrtc.js`
  - Moved RTP reordering onto shared `StreamTransport` jitter helpers for WebRTC audio and timestamp grouped H264 video
  - Moved H264 RTP payload inspection and fragmented FU-A reconstruction onto shared `RtpH264` helpers
  - Tightened H264/RTX handling so fragmented FU-A access units now require valid start/end markers and RTP sequence continuity before emission
  - Bounded WebRTC video jitter draining per tick to avoid large keyframes monopolising the event loop
  - Simplified WebRTC stream state by removing retained IDR payload buffers, unused RTP/SPS audit fields, and unused PLI reason tracking
  - Improved WebRTC audio timestamp handling by keeping source timing aligned to the RTP clock and replacing hard timestamp resync with bounded low queue catch up
  - Removed synthetic WebRTC audio gap filling so diagnostics now expose real upstream or output pauses instead of masking them with silent PCM
  - Added targeted diagnostics for keyframe emission, shallow audio queues, and slow output writes to assist streaming troubleshooting

- `streamer.js`
  - Fixed shutdown ownership so camera shutdown stops owned streamers only once, avoiding duplicate transport close logs and duplicate live/recording teardown during Homebridge shutdown
  - Explicitly removes stopped streamers from the shared output scheduler during full teardown
  - Added output policy controls for audio before keyframe handling and improved backpressure diagnostics
  - Reduced audio gap debug logging noise while retaining gap counters in support diagnostics

- `nexustalk.js`
  - Kept NexusTalk playback on the direct ordered TLS media path
  - Improved bundled AAC audio timestamp progression by removing the previous 120ms advancement cap

- `mediatimeline.js`, `ringbuffer.js`
  - Improved retained timeline trimming so untimed items and stale output cursors cannot retain old media indefinitely
  - Added RingBuffer logical index helpers and iterable support for shared media and jitter queue handling
  - Simplified RingBuffer tail insertion while preserving configured maximum capacity limits

## [0.4.3-alpha.5] - 2026-05-16

### Changed

- `system.js`
  - Added backoff to the Nest API subscribe loop after upstream failures or timeouts to avoid rapid retry/log loops during Nest service outages
  - Added matching backoff to the Google API observe restart loop so gRPC observe failures do not retry aggressively during upstream outages
  - Restored the normal low latency subscribe/observe cadence automatically after the next successful upstream response

- `streamtransport.js`, `nexustalk.js`, `webrtc.js`
  - Centralised transport lifecycle debug logging in `StreamTransport` and folded host/session details into the shared state log line
  - Reduced duplicate NexusTalk/WebRTC connection debug lines during connect, redirect, reconnect, and ready transitions
  - Centralised stream resolution/FPS debug reporting in `StreamTransport` with generic media metadata log messages
  - Centralised public transport API error handling in `StreamTransport` wrappers while protocol implementations now use `doOpen`, `doClose`, `doUpdate`, and `doSendAudio` hooks

- `nexustalk.js`
  - Fixed NexusTalk talkback stop handling by preserving the explicit empty audio payload field when encoding `AudioPayload`, allowing the backend to return `TALKBACK_END` instead of closing the stream socket

## [0.4.3-alpha.4]

Release date: May 2026; the exact day was not recorded in the original notes (`2026/05/xx`).

### Changed

- `webrtc.js`
  - Further relaxed WebRTC audio hard resync tolerance for delayed callbacks after long running stream testing
  - Added WebRTC audio micro gap tolerance so small timestamp holes are absorbed by queued real audio instead of immediately inserting blank PCM
  - Reduced WebRTC audio gap debug noise by suppressing isolated single frame fills when the queued audio depth remains healthy
  - Deferred automatic WebRTC reconnect startup until teardown has fully cleared to avoid a reconnect attempt getting stuck at `transport-connecting`

## [0.4.3-alpha.3] - 2026-05-13

### Changed

- `webrtc.js`
  - Increased WebRTC audio playout delay to improve tolerance of transport jitter before PCM is handed to `Streamer`
  - Relaxed WebRTC audio hard resync thresholds so delayed callbacks do not create avoidable short silence fill gaps
  - Changed audio silence fill so empty queue ticks are not treated as gaps unless RTP derived timing shows audio is actually due
  - Added sustained audio starvation recovery that reconnects only when audio fill persists while video remains active
  - Added a small video RTP reorder window before H264 FU-A assembly so delayed fragments and RTX recovery can arrive before incomplete frames are abandoned
  - Added an extra young FU-A timestamp switch guard at the drop point to avoid abandoning very recent non keyframe fragments
  - Normalised recovered RTX packets into the original RTP sequence path before H264 packet parsing
  - Preserved original RTP receive time through the video reorder buffer so emitted source media timestamps are not biased by packet hold time
  - Added a keyframe request in flight guard so repeated PLI requests cannot stack during recovery

- `streamer.js`
  - Slightly increased live stream playout delay to smooth small transport jitter without changing recording playout behaviour
  - Added adaptive live playout delay so `Streamer` can absorb temporary source jitter and relax back toward lower latency after stable output
  - Added transport media quality counters to support dumps for audio fill, video reorder recovery, keyframe requests, video drops, and reconnect reasons

- `streamtransport.js`
  - Added shared transport diagnostics counters for media quality and reconnect reason tracking
  - Tightened emitted media frame metadata normalisation before frames are passed to `Streamer`

- `nexustalk.js`
  - Added transport video drop accounting when an oversized pending NexusTalk frame is reset

- `plugins/camera.js`
  - Tightened the camera/streamer boundary so camera setup now centralises Streamer and transport construction
  - Awaited Streamer teardown when migration or streaming protocol changes require replacing the active streamer

## [0.4.3-alpha.2] - 2026-05-13

### Changed

- `streamer.js`
  - Reworked the media pipeline to use a shared `MediaTimeline` for retained media buffering and indexed playback
  - Added independent video/audio cursors per output session to improve live stream pacing and prevent audio starvation behind bursty video delivery
  - Improved live camera stream pacing to reduce bursty delivery into ffmpeg
  - Ensured media timestamps strictly advance when an upstream source repeats or regresses timestamps
  - Added catch up handling for lagging outputs to recover smoothly without excessive burst playback
  - Added decoder safe startup handling with optional keyframe gating for recording outputs
  - Added automatic SPS/PPS bootstrap injection for H264 outputs before first keyframe when required
  - Avoided writing an extra H264 start code for video already normalised to Annex-B before output
  - Adjusted live audio/video drain limits to reduce small audio pauses when video frames arrive in bursts
  - Decoupled live output audio/video cursors so due audio is not pinned behind capped or bursty video output
  - Added support dump diagnostics for:
    - source media arrival gaps
    - output write gaps
    - output catch up behaviour
    - audio blocked behind capped video output
  - Added transport abstraction layer support via `StreamTransport` for protocol specific stream backends

- `mediatimeline.js`
  - Added shared ordered media timeline implementation for retained camera media
  - Added media specific indexes for video, audio, and keyframes to improve lookup performance
  - Added efficient decoder safe keyframe discovery for new live and recording sessions
  - Improved retention trimming using protected output cursors

- `streamtransport.js`
  - Added new shared transport base class for camera streaming backends
  - Standardised transport lifecycle handling (`connecting`, `ready`, `reconnecting`, `closed`)
  - Added shared codec metadata reporting and media statistics collection
  - Added shared stream health helpers for bad event windows, recovery scoring, and delta suppression state
  - Added unified transport to streamer media interface for complete audio/video frame delivery

- `webrtc.js`
  - Refactored WebRTC streaming to use the new `StreamTransport` architecture
  - Requested a startup keyframe after the incoming video SSRC is known so WebRTC live streams do not wait for the natural keyframe cadence
  - Allowed slower startup keyframe assembly and delayed decoder ready output until SPS/PPS parameter sets are available
  - Added a small paced audio playout queue with bounded silence fill so short WebRTC RTP callback gaps do not starve ffmpeg audio input
  - Removed temporary WebRTC hot path and raw audio timing probes after moving RTP reordering onto the shared transport jitter helper
  - Moved generic WebRTC stream health bookkeeping onto shared `StreamTransport` helpers while keeping WebRTC specific PLI/recovery decisions local
  - Added runtime transport update support for refreshed OAuth2 credentials and Google Home device UUID changes
  - Improved internal stream recovery and transport lifecycle handling

- `nexustalk.js`
  - Refactored NexusTalk streaming to use the new `StreamTransport` architecture
  - Added runtime transport update support for refreshed access tokens, Nest/Google device UUID changes, NexusTalk host updates, and Google authentication mode changes
  - Improved NexusTalk host change handling so active sessions reconnect cleanly when the backend redirects or changes host
  - Always request AAC audio from NexusTalk to keep the upstream media profile aligned with the ffmpeg input pipeline
  - Improved offline/unreachable camera handling so `ERROR_LEAF_NODE_CANNOT_REACH_CAMERA` no longer causes rapid reconnect loops
  - Improved separation between transport responsibilities and HomeKit facing stream output

- `plugins/camera.js`
  - Refactored camera stream setup to inject protocol transports (`WebRTC` / `NexusTalk`) into the shared `Streamer` pipeline
  - Added dynamic transport updates for API access changes without recreating streamer instances
  - Added support for passing shared API access configuration into transport backends
  - Reserved prepared live stream UDP ports until session cleanup to prevent local port reuse between simultaneous viewers and talkback paths
  - Improved migration handling when switching between Nest and Google Home streaming backends

## [0.4.2-beta.4] - 2026-05-11

### Added

- `plugins/protect.js`
  - Added `StatusActive` and `StatusFault` handling to the carbon monoxide service to mirror the smoke service

### Changed

- `plugins/protect.js`
  - Split smoke and carbon monoxide fault reporting so each service uses its own component self test result while still faulting when the Protect is offline or expired
  - Improved Google API Protect heat/temperature mapping using the temperature fault trait instead of PIR motion data

- `config.schema.json` / `config.js`
  - Tightened account validation so blank Google/Nest credential fields are rejected
  - Ignored placeholder Home/Device override rows at runtime unless they include a home name or device serial number

### Fixed

- `plugins/protect.js`
  - Fixed Nest Protect `wired_or_battery` translation so `0` is treated as wired and `1` as battery
  - Fixed Google API Protect safety summary failure parsing for smoke, CO, and temperature self test status

- `config.schema.json` / `config.js`
  - Fixed Homebridge UI-X config validation warnings caused by optional blank Home/Device placeholder rows

## [0.4.2-beta.3] - 2026-05-10

### Changed

- Follow up beta after `v0.4.2-beta.2` was unpublished.

- `plugins/camera.js`
  - Forwarded updated camera auth/host details to already created streamer instances

- `system.js`
  - Injected camera API auth details before initial camera/doorbell/floodlight accessory setup so streaming backends receive credentials during first construction

### Fixed

- `HomeKitDevice`
  - Fixed partial `.UPDATE` payload handling so updates such as refreshed camera API credentials are merged with existing device data before validation
  - Prevents auth only updates from being dropped when they do not include required full device metadata fields

- `plugins/camera.js`
  - Fixes active NexusTalk/WebRTC streams continuing to use stale credentials after token refresh

## [0.4.2-beta.2] - 2026-05-10 [YANKED]

> This version was unpublished due to issues identified after release.

### Added

- `connections.js`
  - Added a dedicated connection manager for Nest/Google account runtime state, authorisation, token refresh, retry scheduling, gRPC transport ownership, and snapshot waiter cleanup

### Changed

- `connections.js`
  - Moved runtime connection building out of `config.js`; configuration processing now stays focused on validation/defaulting
  - Excluded accounts are now filtered during connection creation and are not stored in runtime connection state
  - Consolidated initial authorisation, retry backoff, and token refresh into a single lifecycle timer per connection

- `system.js`
  - Wired platform startup to the new `Connections` manager after Homebridge has finished loading
  - Tightened subscribe/observe loop rescheduling so stale in flight requests cannot restart loops after shutdown
  - Quietened duplicate Google camera activity history timeout logging by treating gRPC request timeouts as no recent events

### Removed

- `system.js`
  - Removed inline account authorisation and reconnect handling from the platform manager

### Fixed

- `plugins/heatlink.js`
  - Fixed EveHome GET message handling for Heat Link history/status payloads

## [0.4.2-beta.1] - 2026-05-09

This beta focuses on thermostat and Heat Link control path fixes. Please test thermostat setpoint changes and any systems with optional fan, humidifier, dehumidifier, or hot water controls.

**Historical validation notes:**

- Verify heat mode setpoint changes stick after HomeKit/Home app changes
- Verify cool mode setpoint changes stick where cooling is supported
- Verify range/auto heat and cool thresholds still behave correctly
- Verify fan speed controls appear only where supported
- Verify humidifier/dehumidifier threshold controls appear and disappear correctly
- Verify Heat Link hot water temperature and boost controls appear only when supported

### Added

- `plugins/thermostat.js`
  - Added/removes humidifier and dehumidifier threshold characteristics when capabilities change after startup

- `plugins/heatlink.js`
  - Added dynamic HomeKit service handling for hot water temperature and hot water boost capability changes

### Changed

- `plugins/*.js`
  - Aligned device plugins description/name generation with shared device naming handling

- `plugins/thermostat.js`
  - Improved dynamic fan setup so newly added fan services use the incoming device state during update processing
  - Improved dynamic humidifier/dehumidifier setup so newly added services and threshold characteristics use the incoming device state
  - Updated humidity control valid values when humidifier/dehumidifier capabilities change

- `plugins/heatlink.js`
  - Hot water temperature control now appears only when usable temperature data is available
  - Newly added hot water services now initialise from the incoming device state during update processing

### Fixed

- `plugins/thermostat.js`
  - Fixed HomeKit `TargetTemperature` writes so heat mode updates the Nest heating setpoint and cool mode updates the Nest cooling setpoint

## [0.4.0-beta.16] - 2026-04-26

### Added

- `plugins/*`
  - Added support for `whereLabel.literal` in Google protobuf data as primary location source
  - Added case insensitive deduplication between description and location to prevent duplicate names (e.g. "Front Door - Front Door")

- `grpctransport.js`
  - Introduced structured gRPC result handling with `status`, `message`, `code`, and `error` fields
  - Added consistent error propagation for decode, handler, and transport failures

### Changed

- Standardised device description and location handling across all device types for improved HomeKit naming consistency, resulting in cleaner and more user friendly accessory names

- `plugins/*`
  - Improved fallback handling to use `whereAnnotationRid` when literal labels are not present
  - Refined device specific location handling:
    - Thermostat, Protect, Heat Link, Temperature Sensors: use room (`where`) only
    - Camera/Doorbell: prefer room (`where`) with optional fixture fallback
    - Locks: prefer fixture (door) naming with room as secondary context where applicable
  - Ensured consistent string handling using safe `String(...).trim()` patterns across description translators

- `grpctransport.js`
  - Improved transport error classification and timeout detection
  - Normalised gRPC trailer handling to expose server status codes via `code`
  - Improved debug logging to include status, code, message, and frame counts for easier troubleshooting

## [0.4.0-beta.15] - 2026-04-24

### Added

- `system.js`
  - Added validation of restored cached accessories during startup

- `plugins/camera.js`
  - Added back missing `Active` characteristic back to motion sensor, as got dropped during recoding (required for HKSV recording)

### Changed

- Replaced `isNaN(...)` checks with `Number.isFinite(Number(...))` across the code base for stricter numeric validation

- `system.js`
  - Invalid or incomplete accessories are now removed from cache to prevent stale state issues

- `plugins/camera.js`
  - Refined camera online/offline transitions to ensure correct buffering and recording behaviour

### Fixed

- `plugins/camera.js`
  - Fixes recordings not triggering after plugin restart

## [0.4.0-beta.14] - 2026-04-22

Perhaps 13 is an unlucky number? I broke some things :-( Thanks to [@marving11](https://github.com/marving11) for catching these.

### Changed

- `plugins/camera.js`
  - Updated migration logic to use `migrating !== true` instead of strict `false`
  - Improved handling of Nest <-> Google migration states
  - Minor translation logic refinements

### Removed

- `webrtc.js`
  - Removed dependency on `SOURCE_CONNECTING` for async flow control

### Fixed

- `webrtc.js`
  - Fixed WebRTC connection gating issues causing premature connect aborts

- `plugins/camera.js`
  - Fixed streaming protocol detection for non migrated devices

## [0.4.0-beta.13] - 2026-04-21

### Added

- `plugins/homeaway.js`
  - Added Home/Away accessory exposing structure occupancy as an OccupancySensor

- `plugins/tempsensor.js`
  - Added generation values to temperature sensors [@mtcislak-max](https://github.com/mtcislak-max)

### Changed

- `streamer.js`
  - Refinements to playout buffer

- `system.js`
  - Minor code fixes

### Removed

- `thermostat.js`
  - Removed OccupancySensor service from thermostat devices

### Fixed

- `nexustalk.js`
  - Fixed reauthorisation handling (use reconnect flow instead of inline reauth)
  - Fixed reconnect race condition with `streamer.js`

- `streamer.js`
  - Prevented stale video frames from previous sessions affecting new stream state on reconnect

## [0.4.0-alpha.24] - 2026-04-18

### Added

- Implemented a playout smoothing buffer in `streamer.js`

### Fixed

- Fixed reauthorisation issues in `nexustalk.js`

- Fixed notification for authorisation token changes to camera devices

## [0.4.0-alpha.23] - 2026-04-16

### Added

- Added `active_rcs_sensor_temperature` to thermostat data model and aligned behaviour across Google and Nest APIs

### Changed

- Refactored thermostat, temperature sensor, lock, camera, and protect data processing to use a unified field mapping structure

- Simplified `processRawData()` across modules to align with updated implementation

- Temperature sensor now derives associated thermostat directly from thermostat relationships during processing

- Thermostat `current_temperature` now consistently reflects the active remote sensor when selected

- Improved handling of partial vs full updates using shared mapping logic

- Reduced complexity and duplication in device processing pipelines

- Improved consistency between Google and Nest data handling

- Cleaner separation of responsibilities between device modules

- More predictable and maintainable data flow

- Relaxed live camera stream startup logic to improve compatibility with older Nest cameras (Hello, Indoor, Outdoor)

- Live streams now attach directly to the buffer and begin output immediately instead of waiting for a recent keyframe

- Improves stream startup time and resolves cases where live view would fail to start

- Recording (HKSV) pipeline unchanged

### Removed

- Removed cross device raw data mutation between thermostat and temperature sensor modules

## [0.4.0-alpha.22] - 2026-04-13

Due to the volume of changes in this release, versioning has been reverted to alpha

### Added

- Added reusable `RingBuffer` implementation for media queueing

- Added shared Google gRPC transport for protobuf based API communication
  - Centralised HTTP/2 session pooling and lifecycle management
  - System level Google API communication now uses HTTP/2 (gRPC)
  - Improved request/response parsing and validation
  - Improved error handling and terminal state tracking

### Changed

- Reworked stream processing in `streamer.js` using a shared `RingBuffer` to eliminate O(n) buffer shifts and reduce latency

- Improved live stream startup, catch up, and playback responsiveness

- Simplified and stabilised output loop timing for more consistent real time playback

- Improved fallback frame handling for missing or delayed video

- Improved internal tracking of streaming, recording, and buffering state transitions

- Refactored WebRTC pipeline in `webrtc.js`
  - Improved H264 NAL unit handling and FU-A reassembly
  - Improved RTP packet handling, ordering, and jitter tolerance
  - Improved stream readiness and startup behaviour

- Integrated gRPC transport into WebRTC (Google Foyer) signaling and control

- Improved NexusTalk stability and buffering (aligned with new streamer model)

- Small fix in `thermostat.js` for eco mode temperature checks

- _Testing_ direct local WebRTC stream path enabled by default for Google Home cameras (bypassing remote relay where available) in `webrtc.js`

- _Testing_ 15fps default live transcoding output to better match source frame rate in `camera.js`

### Removed

- Removed `localAccess` device configuration option

### Fixed

- Fixed issue where stream startup details (resolution and FPS) were not always logged in `streamer.js`

- Fixed configuration schema types (`fanDuration`, `hotwaterBoostTime`, `motionCooldown`, `doorbellCooldown`)  
  [@retuer-commits](https://github.com/retuer-commits)

- Fixed regression from `0.3.9` where Nest x Yale locks were no longer discovered  
  [@DigitalFokus](https://github.com/DigitalFokus)

## [0.4.0-beta.12] - 2026-04-09

### Added

- Added `ffmpegTranscode` option (global and per device, disabled by default) to enable optional video/audio transcoding for live streams

### Changed

- Updated project dependencies: `protobufjs` and `HomeKitDevice`

- Refined streaming pipeline across `streamer.js`, `nexustalk.js`, and `webrtc.js`

- Adjusted live streaming pacing to improve startup reliability and compatibility with WebRTC sources

- Updated ffmpeg live stream startup in `camera.js` to wait up to 2000ms for the stream source to become ready

- Refactored snapshot handling to centralise caching and protobuf freshness logic in `system.js`

- Improved snapshot responsiveness by prioritising recent cached images over immediate protobuf refreshing

### Removed

- Removed per camera snapshot caching from `camera.js` to simplify the pipeline and avoid duplicate logic

## [0.4.0-beta.11] - 2026-04-02

### Changed

- Refactored streaming pipeline to use frame based video/audio handling across WebRTC and NexusTalk

- Updated Streamer to operate as a unified media output layer

- Improved WebRTC RTP handling with basic jitter buffering for smoother playback

- General stability and performance improvements for live streaming and HKSV

### Fixed

- Fixed HomeKit talkback audio reliability issues

## [0.4.0-beta.10] - 2026-04-02 [YANKED]

> ⚠️ This release was pulled and is no longer available.

### Changed

- This version was unpublished due to issues identified after release.

## [0.4.0-beta.9] - 2026-04-01

### Changed

- Standardised module header documentation across the codebase

### Fixed

- Fixed memory leak introduced in `0.4.0-beta.8` affecting long running camera streams

## [0.4.0-beta.8] - 2026-03-31

### Changed

- Refactored NexusTalk and Streamer to use frame based output instead of packet based handling

- Improved streaming performance and stability, especially under load (multiple active cameras)

- Optimised output scheduling to skip inactive streamers and reduce CPU usage

- General efficiency improvements across streaming pipeline

## [0.4.0-beta.7] - 2026-03-30

### Added

- Added support dump statistics when live streams end for improved troubleshooting

- Introduced detailed streamer metrics (startup timing, packets, drops, outputs, last activity)

### Changed

- Refined video gating for more reliable keyframe handling and stream startup

- Improved source state tracking and reconnect visibility

- General streaming pipeline refinements and cleanup

## [0.4.0-beta.6] - 2026-03-28

### Added

- Added logging and cleanup around talkback stream handling

### Changed

- Main changes are around the video/audio pipelines in `webrtc.js` and `streamer.js` to improve stability and recovery from packet loss, especially for video streams

[Unreleased]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/compare/v1.0.0-beta.27...HEAD
[1.0.0-beta.27.test.1]: https://www.npmjs.com/package/homebridge-nest-accfactory/v/1.0.0-beta.27.test.1
[1.0.0-beta.27]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/compare/v1.0.0-beta.26...v1.0.0-beta.27
[1.0.0-beta.26]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/compare/v1.0.0-beta.25...v1.0.0-beta.26
[1.0.0-beta.25]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/compare/v1.0.0-beta.24...v1.0.0-beta.25
[1.0.0-beta.24]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/compare/v1.0.0-beta.23...v1.0.0-beta.24
[1.0.0-beta.23]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/compare/v1.0.0-beta.22...v1.0.0-beta.23
[1.0.0-beta.22]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/compare/v1.0.0-beta.21...v1.0.0-beta.22
[1.0.0-beta.21]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/compare/v1.0.0-beta.20...v1.0.0-beta.21
[1.0.0-beta.20]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/compare/v1.0.0-beta.19...v1.0.0-beta.20
[1.0.0-beta.19]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/compare/v1.0.0-beta.18...v1.0.0-beta.19
[1.0.0-beta.18]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/compare/v1.0.0-beta.17...v1.0.0-beta.18
[1.0.0-beta.17]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/compare/v1.0.0-beta.16...v1.0.0-beta.17
[1.0.0-beta.16]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/compare/v1.0.0-beta.15...v1.0.0-beta.16
[1.0.0-beta.15]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/compare/v1.0.0-beta.14...v1.0.0-beta.15
[1.0.0-beta.14]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/compare/v1.0.0-beta.13...v1.0.0-beta.14
[1.0.0-beta.13]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/compare/v1.0.0-beta.12...v1.0.0-beta.13
[1.0.0-beta.12]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/compare/v1.0.0-beta.11...v1.0.0-beta.12
[1.0.0-beta.11]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/compare/v1.0.0-beta.10...v1.0.0-beta.11
[1.0.0-beta.10]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/compare/v1.0.0-beta.9...v1.0.0-beta.10
[1.0.0-beta.9]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/compare/v1.0.0-beta.8...v1.0.0-beta.9
[1.0.0-beta.8]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/compare/v1.0.0-beta.7...v1.0.0-beta.8
[1.0.0-beta.7]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/compare/v1.0.0-beta.6...v1.0.0-beta.7
[1.0.0-beta.6]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/compare/v1.0.0-beta.5...v1.0.0-beta.6
[1.0.0-beta.5]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/compare/v1.0.0-beta.4...v1.0.0-beta.5
[1.0.0-beta.4]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/compare/v1.0.0-beta.3...v1.0.0-beta.4
[1.0.0-beta.3]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/compare/v1.0.0-beta.2...v1.0.0-beta.3
[1.0.0-beta.2]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/compare/v1.0.0-beta.1...v1.0.0-beta.2
[1.0.0-beta.1]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v1.0.0-beta.1
[0.4.5-beta.7]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.5-beta.7
[0.4.5-beta.6]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.5-beta.6
[0.4.5-beta.5]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.5-beta.5
[0.4.5-beta.4]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.5-beta.4
[0.4.5-beta.3]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.5-beta.3
[0.4.5-beta.2]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.5-beta.2
[0.4.5-beta.1]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.5-beta.1
[0.4.5-alpha.14]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.5-alpha.14
[0.4.5-alpha.13]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.5-alpha.13
[0.4.5-alpha.12]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.5-alpha.12
[0.4.5-alpha.11]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.5-alpha.11
[0.4.5-alpha.10]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.5-alpha.10
[0.4.5-alpha.9]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.5-alpha.9
[0.4.5-alpha.8]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.5-alpha.8
[0.4.5-alpha.7]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.5-alpha.7
[0.4.5-alpha.6]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.5-alpha.6
[0.4.5-alpha.5]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.5-alpha.5
[0.4.5-alpha.4]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.5-alpha.4
[0.4.5-alpha.3]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.5-alpha.3
[0.4.5-alpha.2]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.5-alpha.2
[0.4.5-alpha.1]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.5-alpha.1
[0.4.4-beta.10]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/blob/v1.0.0-beta.1/PRERELEASE_NOTES.md#v044-beta10-20261019
[0.4.4-beta.9]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.4-beta.9
[0.4.4-beta.8]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.4-beta.8
[0.4.4-beta.7]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.4-beta.7
[0.4.4-beta.6]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.4-beta.6
[0.4.4-beta.5]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.4-beta.5
[0.4.4-beta.4]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.4-beta.4
[0.4.4-beta.3]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.4-beta.3
[0.4.4-beta.2]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.4-beta.2
[0.4.4-beta.1]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.4-beta.1
[0.4.3-beta.4]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/blob/v1.0.0-beta.1/PRERELEASE_NOTES.md#v043-beta4-20260810
[0.4.3-beta.3]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.3-beta.3
[0.4.3-beta.1]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.3-beta.1
[0.4.3-alpha.7]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.3-alpha.7
[0.4.3-alpha.6]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.3-alpha.6
[0.4.3-alpha.5]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.3-alpha.5
[0.4.3-alpha.4]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.3-alpha.4
[0.4.3-alpha.3]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.3-alpha.3
[0.4.3-alpha.2]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.3-alpha.2
[0.4.2-beta.4]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.2-beta.4
[0.4.2-beta.3]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.2-beta.3
[0.4.2-beta.2]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.2-beta.2
[0.4.2-beta.1]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.2-beta.1
[0.4.0-beta.16]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/blob/v1.0.0-beta.1/PRERELEASE_NOTES.md#v040-beta16-20260426
[0.4.0-beta.15]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.0-beta.15
[0.4.0-beta.14]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.0-beta.14
[0.4.0-beta.13]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.0-beta.13
[0.4.0-alpha.24]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.0-alpha.24
[0.4.0-alpha.23]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.0-alpha.23
[0.4.0-alpha.22]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.0-alpha.22
[0.4.0-beta.12]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.0-beta.12
[0.4.0-beta.11]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.0-beta.11
[0.4.0-beta.10]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.0-beta.10
[0.4.0-beta.9]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.0-beta.9
[0.4.0-beta.8]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.0-beta.8
[0.4.0-beta.7]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.0-beta.7
[0.4.0-beta.6]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.0-beta.6
[0.4.0-alpha.19]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.0-alpha.19
[0.4.0-alpha.20]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.0-alpha.20
[0.4.0-beta.1]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.0-beta.1
[0.4.0-beta.2]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.0-beta.2
[0.4.0-beta.3]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.0-beta.3
[0.4.0-beta.4]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.0-beta.4
[0.4.0-beta.5]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.0-beta.5
[0.4.3-alpha.1]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.3-alpha.1
[0.4.3-beta.2]: https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/tree/v0.4.3-beta.2
