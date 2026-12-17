<p align="center">
  <a href="https://github.com/n0rt0nthec4t/homebridge-nest-accfactory"><img src="branding/homebridge-nest-accfactory-256.png" alt="Nest Accfactory" width="140" height="140"></a>
</p>

<h1 align="center">Nest Accfactory 1.1.x Alpha</h1>

This development branch adds opt-in HEVC streaming and HomeKit Secure Video (HKSV3) for Nest cameras, doorbells and floodlight cameras in iOS 27 homes. **Existing cameras stay in the 1.0 camera mode by default.** You can test one device without changing the others.

For normal installation, supported devices, account setup and the full configuration reference, see the [main branch README](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/blob/main/README.md).

## What changed since 1.0

| Feature | Default camera mode | Modern camera mode |
| --- | --- | --- |
| Live video | H.264 passthrough unless you enable `ffmpegTranscode` | FFmpeg always converts H.264 to HEVC, even when `ffmpegTranscode` is off |
| Viewers | A separate FFmpeg live output for each viewer | Viewers at the same quality share one encoder. All three quality levels share one Nest source. |
| Stream setup | The plugin manages individual HomeKit streaming sessions | HAP-NodeJS manages local sessions and remote WebRTC viewing |
| Recording | The plugin buffers H.264 and prepares recording fragments | HAP-NodeJS buffers four seconds of high-quality HEVC and handles recording and clip uploads |
| Audio | AAC-ELD for live viewing and AAC for recordings | Mono Opus for live viewing and recordings |
| Two-way audio | WebRTC and NexusTalk on supported cameras | WebRTC only. Keep the default mode if you need NexusTalk talkback. |

> [!IMPORTANT]
> **Enabling recording keeps the high-quality encoder running even when nobody is watching.** This increases CPU usage and can keep a battery camera awake. Apple Home still saves event clips. The other quality levels start on demand.

## Requirements

The higher requirements apply only to cameras where you enable `modernCamera`. The plugin's minimum versions for other devices and the default camera mode are unchanged.

| Component | Default camera mode | Modern camera mode |
| --- | --- | --- |
| Homebridge | 2.4 or later within 2.x | 2.6 with HAP-NodeJS 2.4 or later |
| Node.js | 22.13.0 or later on 22, 24 or 26 | 22.20.0 or later on 22, 24 or 26 for the tested HAP beta |
| Apple Home | Existing HomeKit camera support | An iOS 27 or later home. The plugin cannot check your Apple device versions. |
| Camera | Supported Nest camera or doorbell | Supported camera or doorbell with a microphone |
| FFmpeg | [Standard FFmpeg 8.0+ requirements](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/blob/main/README.md#ffmpeg) | Same requirements plus a working HEVC encoder |

Automated alpha tests used Homebridge `2.6.0-beta.24`, its bundled HAP-NodeJS `2.4.0-beta.24`, Node.js `26.15.0` and FFmpeg `8.0`. Homebridge supplies HAP-NodeJS.

### Check your encoder

Software encoding uses `libx265` with one encoder thread per active quality level. On macOS, enabling `ffmpegHWAccel` allows the plugin to use `hevc_videotoolbox` after a successful test encode. If that check fails, the plugin can use `libx265`.

Check the FFmpeg binary configured in Homebridge. For Docker, run this **inside the Homebridge container**.

```sh
ffmpeg -hide_banner -encoders | grep -E 'libx265|hevc_videotoolbox'
```

The list shows which encoders the binary includes. A listed hardware encoder still needs access to the hardware.

## Test the alpha

This branch is under development. The package version still identifies the previous beta. Use the Git commit to identify the build you tested.

1. On a test system, check out `1.1.x-alpha` and follow the [development setup](CONTRIBUTING.md#development-setup). Run `npm run build` and load the local plugin on your test bridge.
2. Keep your existing account credentials and pairing. The camera setting works independently of the Google Home API setting.
3. In the plugin settings, open **Devices** and select one camera. Use **Refresh homes and devices** if needed.
4. Enable **Modern HomeKit camera (experimental)**, save and restart Homebridge or the plugin's child bridge.
5. Look for `Experimental HomeKit camera with HEVC video tiers` in the startup log. If the camera API or encoder is unavailable, or HAP rejects the options, the plugin logs `Using legacy video` and uses the default services.

For manual setup, merge the following example into the plugin's `devices` array. If the serial number already has an entry, add only the `modernCamera` field to that entry.

```json
{
    "serialNumber": "YOUR_CAMERA_SERIAL",
    "modernCamera": true
}
```

### What to expect on a Nest Hello

The first-generation wired Nest Hello uses these 4:3 output settings. Other aspect ratios have their own dimensions. Increasing the output resolution cannot restore detail missing from the Nest source.

| Quality | Resolution | Frame rate | Target video bitrate | Use |
| --- | --- | --- | --- | --- |
| High | 1152 × 864 | 30 fps | 1400 kbps | Live viewing and recording |
| Medium | 960 × 720 | 30 fps | 760 kbps | Live viewing |
| Low | 320 × 240 | 15 fps | 180 kbps | Live viewing, including Apple Watch testing |

## What needs testing

Automated tests covered synthetic HEVC and Opus streams, viewers sharing an encoder, and switching a cached doorbell between camera modes. **Physical Apple Home playback, two-way audio and HKSV uploads still need verification.**

- Open live view locally and away from home. Include Apple Watch if available.
- Open the same camera on two devices, then close one view and confirm the other keeps playing.
- Check snapshots, motion notifications, doorbell rings and two-way audio on WebRTC cameras.
- Trigger a motion event and play the saved clip in Apple Home. Check the seconds before motion, audio synchronisation and the end of the clip.
- Compare CPU usage with recording enabled and disabled, especially in Docker. Check that cameras left in default mode still work.

When [reporting a problem](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/issues), include the Git commit, camera model, platform, Homebridge, HAP-NodeJS, Node.js and FFmpeg versions. Say which camera mode was active and whether you were viewing locally or remotely. With verbose logging enabled, the `HomeKit requested` line shows the resolution, frame rate and encoder when a modern tier starts. A viewer joining an existing tier may produce no new start line. Redact credentials, personal details and device identifiers from logs.

## Return to the default camera mode

Disable **Modern HomeKit camera (experimental)** or set `modernCamera` to `false`. Restart the bridge and verify live view and recordings. The accessory retains its UUID while HomeKit replaces the streaming services.

**Complete this step before downgrading Homebridge** so the newer HAP version can restore the default camera services.

## Development and Contributions

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup, test commands and contribution guidelines, including what automated checks can and cannot verify.

When distributing derived work, preserve applicable notices, acknowledge homebridge-nest-accfactory as the original project and clearly distinguish inherited code from subsequent changes.

See [Provenance and attribution](CONTRIBUTING.md#provenance-and-attribution) for further guidance.

## Disclaimer

Nest Accfactory is an independent open source project provided **"as is"**, without warranty of any kind, express or implied, including but not limited to warranties of merchantability or fitness for a particular purpose.

Nest Accfactory is not affiliated with or endorsed by Apple or Google. The author of this project shall not be held liable for any damages or issues arising from its use.

Apple, Apple Home and HomeKit are trademarks of Apple Inc. Google, Google Home and Nest are trademarks of Google LLC or its affiliates. Other trademarks belong to their respective owners.

The Google Nest logo, Google Home app icon and Nest app icon displayed in the account type selector are trademarks of Google LLC or its affiliates and identify the corresponding account types. These third party brand assets are not covered by this project's Apache-2.0 licence. Their inclusion does not imply sponsorship, affiliation or endorsement.

Account selector artwork comes directly from the official [Google Home Google Play listing](https://play.google.com/store/apps/details?id=com.google.android.apps.chromecast.app), [Google Nest developer page](https://developers.google.com/home/smart-device-management), and [Nest Google Play listing](https://play.google.com/store/apps/details?id=com.nest.android). The downloaded PNG artwork is preserved unchanged; the UI only scales its display size.
