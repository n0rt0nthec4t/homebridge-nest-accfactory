<p align="center">
  <a href="https://github.com/n0rt0nthec4t/homebridge-nest-accfactory"><img src="branding/homebridge-nest-accfactory-256.png" alt="Nest Accfactory" width="140" height="140"></a>
</p>

<h1 align="center">Nest Accfactory</h1>

<p align="center">
  <b>Your Nest devices. In Apple Home.</b>
</p>

<p align="center">
  <img src="https://img.shields.io/npm/v/homebridge-nest-accfactory/latest?label=npm%40latest&color=%234CAF50" alt="npm latest">
  <img src="https://img.shields.io/npm/v/homebridge-nest-accfactory/beta?label=npm%40beta&color=%23FF9800" alt="npm beta">
  <img src="https://img.shields.io/npm/v/homebridge-nest-accfactory/alpha?label=npm%40alpha&color=%239E9E9E" alt="npm alpha">
  <a href="https://github.com/homebridge/homebridge/wiki/Verified-Plugins"><img src="https://img.shields.io/badge/homebridge-verified-blueviolet?color=%23491F59&style=flat" alt="Verified by Homebridge"></a>
</p>

<p align="center">
  <a href="https://www.buymeacoffee.com/n0rt0nthec4t"><img src="https://img.shields.io/badge/Buy_Me_a_Coffee-FFDD00?logo=buymeacoffee&logoColor=black" alt="Buy Me a Coffee"></a>
</p>

Bring your supported Nest devices into Apple Home through Homebridge, with HomeKit Secure Video for compatible cameras and doorbells. Connect multiple accounts and customise settings for individual devices.

> [!NOTE]
> **1.1.x alpha development branch** — This branch adds [experimental HEVC streaming and recording](#experimental-hevc-camera-support) for iOS 27 homes. Cameras keep their existing settings and streaming behaviour unless you enable the new mode for an individual device.

[Getting Started](#getting-started) · [Supported Devices](#supported-devices) · [Configuration](#configuration) · [FFmpeg](#ffmpeg) · [Modern Cameras](#experimental-hevc-camera-support) · [HomeKit Secure Video](#homekit-secure-video-hksv) · [Additional HomeKit Features](#additional-homekit-features) · [Configuration Reference](#configuration-reference) · [Support](#support-policy)

## Getting Started

1. For the published plugin, install `homebridge-nest-accfactory` from the **Plugins** page in the Homebridge UI. To test this unreleased branch, follow the [development setup](CONTRIBUTING.md#development-setup) from a checkout of `1.1.x-alpha`, run `npm run build` and load the built plugin on your test bridge.
2. Open the plugin settings and add your [Google or Nest account credentials](#configuration).
3. For cameras and doorbells, check that [FFmpeg is installed](#ffmpeg).
4. Save the configuration and restart Homebridge, or the plugin's child bridge if configured.
5. Add the Homebridge bridge to Apple Home if it is not already paired. Follow the pairing instructions shown in the Homebridge UI.

### Requirements

- **Homebridge 2.4 or later within 2.x**. Homebridge 2.5 or later is recommended. The optional [modern camera mode](#experimental-hevc-camera-support) requires Homebridge 2.6 with HAP-NodeJS 2.4 or later.
- **Node.js 22, 24 or 26:** Node.js 22 requires version 22.13.0 or later. Support for Node.js 22 ends on 30 April 2027. Ensure your Homebridge version supports your chosen Node.js version.
- A Nest or Google account with access to the supported devices.
- **FFmpeg 8.0 or later** for cameras and doorbells. See [FFmpeg setup](#ffmpeg) for a compatible build.

## Supported Devices

Nest Accfactory supports the following device families:

- Nest Thermostats
- Nest Protect smoke and carbon monoxide alarms
- Nest Temperature Sensors
- Nest Cameras
- Nest Floodlight Cameras
- Nest Doorbells
- Nest Heat Links
- Nest × Yale Locks

The plugin also provides these **virtual accessories** in Apple Home:

- Home/Away, based on your Nest/Google home's status
- An optional weather accessory for each configured home

The features you see in Apple Home depend on your device model and what your Nest or Google account allows you to control. This plugin supports the devices listed above; it does not add other brands of devices from Google Home.

> [!WARNING]
> Google ended online support for 1st and 2nd generation Nest Learning Thermostats on 25 October 2025. These models are no longer supported by this plugin, but can still be controlled directly on the thermostat. [Learn more](https://support.google.com/googlehome/answer/16233096).

## Configuration

Open the plugin settings in Homebridge to connect your accounts and configure your homes and devices.

Select the authentication method appropriate for your account and installed plugin version.

| Account type | Authentication credentials |
| --- | --- |
| Google Home **(experimental)** | Refresh Token and optional Device ID |
| Google (Nest) | Issue Token URL and Cookie |
| Nest | Access Token |

Advanced settings can also be configured directly in `config.json`. See the [configuration reference](#configuration-reference) for available options.

> [!CAUTION]
> Authentication credentials should be treated as passwords. Never share them in GitHub issues, screenshots, logs or configuration examples.

<a id="google-home-account"></a>

### Google Home

> [!IMPORTANT]
> Google Home sign-in is available in the 1.0.0 betas and this 1.1.x alpha. You can keep your existing account settings when testing modern cameras.

Google Home authentication uses a refresh token obtained through Google Single Sign-On (SSO).

Unlike the Google (Nest) authentication method, this method does not require capturing cookies or network requests from a web browser.

#### Obtaining Your Credentials

Use the macOS command line sign in helper to obtain your Google Home credentials.

1. Download the **universal DMG** from [GitHub Releases](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/releases/tag/mac-sign-in-v0.1.1).
2. Open the disk image and run the following command in Terminal:

   ```sh
   "/Volumes/Nest Accfactory Sign-in/nest-sign-in"
   ```

3. Sign in using the Google account associated with your Google Home devices.
4. Copy the printed **Refresh Token** and associated **Device ID** for the account setup below.

Keep the disk image mounted until the command finishes. The universal download includes native binaries for both Apple Silicon and Intel Macs running **macOS 14 or later**. Neither Node.js nor Xcode is required. The helper is not included in the npm plugin package.

See the [macOS sign in helper documentation](tools/macos-sign-in/README.md) for further information.

> [!NOTE]
> The sign in helper runs independently of Homebridge. Homebridge can continue to run on a Raspberry Pi, Linux server or any other supported platform.

#### Connecting Your Account

1. Open the plugin settings in Homebridge.
2. Under **Accounts**, select **Connect Account**.
3. Select **Google Home** as the account type.
4. Enter your **Refresh Token** and **Device ID**.
5. Select **Check connection** to verify your credentials.
6. Enter a name to identify your account.
7. Select **Add account**.
8. Select **Save** to apply your configuration.

> [!TIP]
> Although the Device ID is optional, it is recommended that you retain the original Device ID obtained alongside your Refresh Token. If omitted, the plugin will generate a Device ID for the account.

Browser `oauth_token` cookies and Android master tokens are not supported by this authentication method.

#### Reconnecting Your Account

If your authentication credentials become invalid, obtain new credentials using the sign in helper. Select **Edit** for the existing account, replace the credentials and select **Check connection** to verify them. Select **Apply account**, then **Save**.

For Google Home accounts, leave **Use Google Home API (experimental)** off unless you want to try a different way to find and control your devices. Some features may be unavailable when this setting is on.

<a id="google-account"></a>

### Google (Nest)

If you use a Google Account to sign in to the Nest web app, you can authenticate using an Issue Token URL and Cookie.

This authentication method requires capturing credentials from the Nest web app using Safari's Web Inspector.

#### Obtaining Your Credentials

1. Open Safari in a **Private Window**.
2. Enable the Develop menu by navigating to **Safari → Settings → Advanced** and enabling **Show features for web developers**.
3. Select **Develop → Show Web Inspector**, then open the **Network** tab.
4. Enable **Preserve Log** or **Preserve Requests**.
5. Enter `issueToken` in the filter box.
6. Navigate to [home.nest.com](https://home.nest.com) and select **Sign in with Google**.
7. After signing in, select the **iframerpc** network request.
8. In the **Headers** section, copy the following values:
   - **Summary → URL:** This is your Issue Token URL.
   - **Request → Cookie:** This is your Cookie. It must include a `SIDCC=` entry. If this entry is missing, the cookie is incomplete and authentication will fail.

#### Connecting Your Account

1. Open the plugin settings in Homebridge.
2. Under **Accounts**, select **Connect Account**.
3. Select **Google (Nest)** as the account type.
4. Enter your **Issue Token URL** and **Cookie**.
5. Select **Check connection** to verify your credentials.
6. Enter a name to identify your account.
7. Select **Add account**.
8. Select **Save** to apply your configuration.

If your credentials expire or become invalid, repeat the credential capture procedure and update your existing account using **Edit**, as described below.

Safari is the supported browser for this credential capture procedure. If credentials obtained using another browser fail, repeat the procedure using Safari.

> [!WARNING]
> Do not sign out of [home.nest.com](https://home.nest.com), as this will invalidate your authentication credentials.

<a id="nest-account"></a>

### Nest (unmigrated)

If you use an original Nest Account that has not been migrated to Google, you will need to obtain an Access Token from the Nest web app.

#### Obtaining Your Credentials

1. Go to [home.nest.com](https://home.nest.com) and select **Sign in with Nest**.
2. After signing in, open [home.nest.com/session](https://home.nest.com/session).
3. Locate the `access_token` near the beginning of the displayed JSON response, for example:

   ```json
   {"2fa_state":"enrolled","access_token":"XXX"}
   ```

4. Copy the value of `access_token`. This is typically a long string beginning with `b`. Ignore any additional `access_token` entries further down the response.

#### Connecting Your Account

1. Open the plugin settings in Homebridge.
2. Under **Accounts**, select **Connect Account**.
3. Select **Nest** as the account type.
4. Enter your **Access Token**.
5. Select **Check connection** to verify your credentials.
6. Enter a name to identify your account.
7. Select **Add account**.
8. Select **Save** to apply your configuration.

> [!WARNING]
> Do not sign out of [home.nest.com](https://home.nest.com), as this will invalidate your authentication credentials.

### Settings UI and Connection Checks

Under **Accounts**, select **Connect Account**, choose your account type and enter the sign in details described above. Select **Check connection** to verify your credentials. A green check icon indicates a successful check. Select **Add account**, then **Save**.

To update an existing account, select **Edit**, replace or update its credentials and use **Check connection** to verify them. Select **Apply account**, then **Save**. Checking the connection is recommended but is not required before applying changes.

You can verify an existing account at any time by selecting **Check connection**. The connection status reflects the most recent check.

Select **Refresh homes and devices** to update the **Homes** and **Devices** tabs for your enabled accounts.

You can also add homes and devices manually before running discovery or if discovery is unsuccessful.

### Multiple Accounts

Multiple Nest and Google accounts can be configured together, including different account types. Add each account separately using its own credentials.

To temporarily skip an account, enable its `exclude` setting. Leave `fieldTest` off unless your account specifically uses Nest's test service.

## FFmpeg

FFmpeg handles live camera video, recordings and two way audio. You only need it if you use cameras or doorbells.

The plugin automatically detects FFmpeg and validates its required capabilities. If it cannot find a suitable installation, the Homebridge log explains what is missing. The [ffmpeg-for-homebridge](https://github.com/homebridge/ffmpeg-for-homebridge) project provides prebuilt downloads.

If you install FFmpeg yourself, the requirements are:

- FFmpeg version **8.0** or later.
- Encoders: `libx264`, `libfdk_aac` and `libopus`.
- Decoder: `libspeex`.

> [!TIP]
> If FFmpeg is installed but the plugin cannot find it, set `ffmpegPath` in the plugin settings. You can provide:
>
> - The full path to FFmpeg, such as `/usr/local/bin/ffmpeg`
> - The folder containing it, such as `/opt/homebrew/bin`
> - A command name your system can run, such as `ffmpeg`

For manual configuration, add this option to your existing plugin entry:

```json
{
    "options": {
        "ffmpegPath": "/usr/local/bin/ffmpeg"
    }
}
```

To use hardware acceleration, enable `ffmpegHWAccel`. This depends on your computer and FFmpeg installation. The plugin checks whether it can use the hardware and falls back to software encoding where supported.

## Experimental HEVC camera support

The 1.1.x alpha lets you switch individual cameras, doorbells and floodlight cameras to the new HomeKit camera services. **Modern mode is off by default.** You can test one camera and leave the others on the existing services.

| Feature | Default mode | Modern mode |
| --- | --- | --- |
| Live video | H.264 passthrough unless you enable `ffmpegTranscode` | HEVC at three quality levels. Viewers at the same quality share an encoder. |
| Recording | The plugin buffers H.264 and prepares clips for HomeKit | HAP-NodeJS keeps four seconds of high-quality HEVC video buffered while recording is enabled |
| Two-way audio | WebRTC and NexusTalk on supported cameras | WebRTC only |

> [!IMPORTANT]
> **Recording can keep the camera and encoder running continuously.** This uses CPU even when nobody is watching and can drain a battery camera. Apple Home still saves event clips. The medium and low quality encoders run only when requested.

### Before you enable it

- Use an iOS 27 or later home. The plugin cannot check the software versions of your Apple devices.
- Use Homebridge 2.6 with HAP-NodeJS 2.4 or later. Automated tests used Homebridge `2.6.0-beta.24`, HAP-NodeJS `2.4.0-beta.24` and Node.js `26.15.0`. That HAP beta supports Node.js 22.20 or later on Node 22, Node 24 and Node 26.
- Choose a camera with a microphone. Keep the [standard FFmpeg requirements](#ffmpeg) and add an HEVC encoder. The plugin uses `libx265` for software encoding. On macOS, enabling `ffmpegHWAccel` allows the plugin to use `hevc_videotoolbox` after a successful test encode.
- For Docker, check the FFmpeg binary **inside the Homebridge container**. Run `ffmpeg -hide_banner -encoders | grep libx265` to check software encoder availability.

### Enable and verify one camera

1. In the plugin settings, open **Devices** and select the camera. Use **Refresh homes and devices** if needed.
2. Enable **Modern HomeKit camera (experimental)**, save and restart Homebridge or the plugin's child bridge.
3. Look for `Experimental HomeKit camera with HEVC video tiers` in the startup log. If setup falls back to the existing services, the log will say `Using legacy video`.
4. Try live view in Apple Home, then check remote viewing and [event recordings](#homekit-secure-video-hksv) separately. The automated tests use synthetic media. Playback on physical Apple devices and recording uploads still need verification.

For manual configuration, add `"modernCamera": true` to the camera's existing entry in the plugin's `devices` array. If the camera has no entry yet, add one using its serial number.

### Return to the default mode

Turn off **Modern HomeKit camera (experimental)** and restart the bridge. The accessory keeps its UUID while HomeKit replaces its streaming services. **Do this before downgrading Homebridge** so the newer HAP version can restore the default services.

## HomeKit Secure Video (HKSV)

**HomeKit Secure Video (HKSV)** support is enabled for compatible Nest cameras and doorbells. Camera streaming and recording require the [FFmpeg prerequisites](#ffmpeg).

To record, configure a compatible Apple home hub and an eligible iCloud+ plan, then enable recording in the camera's Apple Home settings. See [Apple's HomeKit Secure Video setup guide](https://support.apple.com/guide/icloud/mm7c90d21583/icloud).

### Recording Settings

HKSV support does not enable continuous recording. Choose streaming and recording permissions in the Apple Home app for when people are home or away; enable recording there to use the HKSV timeline.

### Motion Events and Recording

> [!IMPORTANT]
> Turn on motion detection for your camera in the Nest or Google Home app, as well as enabling recording in Apple Home. The plugin needs your camera to report motion before it can trigger a motion recording. Enabling recording in Apple Home alone is not enough.

Choose which events to save, such as people, animals, vehicles or packages, in Apple Home. Apple Home uses its own video analysis; the plugin does not use Nest/Google's event labels to make those choices.

## Doorbell Rings and Quiet Time

Doorbell presses trigger alerts in Apple Home unless Quiet Time is active in the Nest or Google Home app.

The physical indoor chime setting does not affect Apple Home notifications, Apple TV doorbell alerts or HomePod chimes.

HomePod chimes must be enabled separately in Apple Home. Open the doorbell accessory's settings, select **Chime on HomePod** and enable the speakers you want to use.

See [Apple's HomePod settings guide](https://support.apple.com/guide/homepod/apde6dc8093d/homepod) for more information.

<a id="custom-homekit-characteristics"></a>

## Additional HomeKit Features

Compatible HomeKit apps such as [Eve](https://www.evehome.com/en-us/eve-app) provide access to additional device information, controls and history beyond what Apple Home displays.

Available features include:

- **Eco Mode:** Enable manual Eco mode or turn Eco mode off on supported thermostats.
- **Active Temperature Sensor:** Choose whether the thermostat uses its internal temperature sensor or a paired Nest Temperature Sensor to control heating and cooling. Enable this setting on the sensor you want to use. Turning it off on the selected remote sensor returns control to the thermostat's internal sensor.
- **Device history:** View supported temperature, humidity, motion and other device history.
- **Replace By Date:** View a Nest Protect's replacement date. This value is read-only.

Availability and support for scenes and automations depend on your device, account integration and HomeKit app.

## Configuration Reference

Most users can manage settings through the Homebridge UI. This section explains the options available there and the additional settings you can enter in `config.json`.

<details>

<summary>Example config.json entry for manual setup</summary>

The example below is **one plugin entry**, placed inside Homebridge's `platforms` list. This example shows Nest and Google (Nest) accounts only; Google Home accounts are omitted. Include only the accounts you use and replace the placeholder sign in details.

```json
{
    "accounts": [
        {
            "name": "Nest",
            "type": "nest",
            "access_token": "<nest access token>"
        },
        {
            "name": "Google",
            "type": "google",
            "issueToken": "<google issue token>",
            "cookie": "<google cookie>"
        }
    ],
    "options": {
        "eveHistory": true,
        "debug": false
    },
    "homes": [
        {
            "name": "Main Home",
            "elevation": 321,
            "weather": true
        }
    ],
    "devices": [
        {
            "serialNumber": "XXXXXXXX",
            "name": "XXXXX Device",
            "exclude": false
        },
        {
            "serialNumber": "YYYYYYYY",
            "name": "YYYYY Device",
            "humiditySensor": true
        }
    ],
    "platform": "NestAccfactory"
}
```

</details>

### Global Options

In the UI, event logging defaults are under **Devices → Global defaults → Event logging**. Verbose logging, video processing logs and support dumps remain under **Options → Diagnostics and Troubleshooting**.

These settings apply to all devices. Most can be customised using device overrides; see the exceptions below. In `config.json`, place them under `"options"`.

| Name                 | Description                                                                                    | Default             |
| -------------------- | ---------------------------------------------------------------------------------------------- | ------------------- |
| `debug` | Show detailed plugin logs for troubleshooting; separate from Homebridge's debug setting | `false` |
| `eveHistory` | Provide device history in the Eve app where supported | `true` |
| `exclude` | Exclude all devices from Apple Home | `false` |
| `ffmpegDebug` | Collect camera troubleshooting details; also enable `debug` to see the logs | `false` |
| `ffmpegHWAccel` | Use hardware acceleration for camera video when supported by your system | `false` |
| `ffmpegPath` | Location of FFmpeg. Leave unset for automatic detection | Automatic detection |
| `ffmpegTranscode` | Transcode H.264 live video for compatibility. Modern mode always transcodes to HEVC | `false` |
| `logHotWaterEvents` | Log Heat Link hot water requests and boost, heating activity and target changes unless overridden per device | `false` |
| `logMotionEvents` | Log supported camera, doorbell and Nest Protect motion events unless overridden per device | `true` |
| `logThermostatEvents` | Log thermostat mode and target temperature changes with their source unless overridden per device | `false` |
| `maxStreams` | Maximum simultaneous live views per camera (1–4); HKSV recording is separate | `2` |
| `supportDump` | Log Nest/Google device data to help investigate a problem | `false` |

> [!NOTE]
> Use `supportDump` when requested for troubleshooting. These dumps hide sign in details, personal information, network addresses and camera URLs. Other logs can still include device names and identifiers, so check them before sharing.

### Device Overrides

Device overrides allow you to customise settings for individual devices.

#### Discovery and Editing

Select **Refresh homes and devices** to update discovery for enabled accounts, including while editing an account. Under **Devices**, select a tile to open a discovered device, including virtual Weather and Home/Away devices. Opening an editor leaves your configuration unchanged. Editing a setting creates or updates an override.

When no devices have been discovered, you can manually add a device using its serial number. Serial numbers are not case sensitive.

> [!NOTE]
> Device discovery may take a few moments, and some devices may not appear immediately. Existing overrides are retained even if a device is temporarily unavailable. Discovering devices does not change your saved configuration.

Device names shown in the settings are provided by Nest or Google. You can also assign a description to an override for easier identification. This does not change the device's name in Apple Home.

#### Validation

If invalid input prevents saving, select **Review setting** to open the affected editor and focus the field. If a device is no longer available, refresh discovery or use **Discard invalid input** to clear unfinished values.

Use one override per device serial number and one per home name. Matching ignores case and surrounding whitespace. The settings UI flags duplicates and requires you to correct or remove them before saving. If duplicates exist in `config.json`, the plugin logs a warning at startup and uses the first matching entry.

#### Settings Inheritance

By default, devices inherit applicable home and global settings. Motion, thermostat and hot water event logging use the corresponding global default unless explicitly set for a device. A subtle outline marks controls with an explicit device override, even when the value matches the default. Changing a setting creates an override for that device.

> [!TIP]
> Hover over a setting to see whether it uses a home setting, a global default, a built in default or an explicit override.

An explicit device setting takes priority over its global default, including when set to off. For device inclusion, the plugin checks the device first, then its home, then the global setting. A weather station also requires Weather to be enabled for its home.

#### Individual Device Settings

Options for individual devices include:

- **Cameras and doorbells:** Cooldown durations can be set between 0 and 300 seconds. Leave these blank to use the default.
- **Thermostats:** Fan duration can be selected from supported Nest presets or left at the device default. **Thermostat change logging** follows the global thermostat event logging setting, which defaults to off. Enable it to log HomeKit requests and mode or target temperature updates reported by Nest/Google. HomeKit requests include commands from Apple Home and the Homebridge Accessories menu. When disabled, these routine messages are suppressed at both normal and debug levels. Errors and warnings remain visible.
- **Heat Links:** Hot water boost duration offers 30 minutes, 1 hour or 2 hours. Temperature limits use increments of 0.5°C. Leave overrides blank to use the defaults: 30 minutes and 30–70°C. Temperature control requires a compatible Heat Link. **Hot water change logging** follows the global hot water logging setting, which defaults to off. Enable it to log HomeKit requests and reported changes to boost, water heating activity and supported target temperatures. Set this override on the Heat Link itself.

| Name                 | Description                                                                                    | Default                      |
| -------------------- | ---------------------------------------------------------------------------------------------- | ---------------------------- |
| `doorbellCooldown` | Time between doorbell press events | `60s` |
| `eveHistory` | Provide device history in the Eve app where supported | Inherits global setting |
| `exclude` | Exclude this device; explicit `false` can include it despite a home/global exclusion | Inherits home/global setting |
| `fanDuration` | Thermostat fan runtime, rounded to a supported Nest preset | Reported by device |
| `ffmpegDebug` | Collect camera troubleshooting details; also enable global `debug` to see the logs | Inherits global setting |
| `ffmpegHWAccel` | Use hardware acceleration for camera video when supported by your system | Inherits global setting |
| `ffmpegTranscode` | Transcode H.264 live video for compatibility. Modern mode always transcodes to HEVC | Inherits global setting |
| `heatLinkSerialNumber` | Physical Heat Link serial to use when missing; set on the parent thermostat entry in JSON | Reported by device |
| `heatLinkSoftwareVersion` | Heat Link firmware version to use when missing; set on the parent thermostat entry in JSON | Reported by device |
| `hotwaterBoostTime` | Heat Link hot water boost duration, rounded to 30, 60 or 120 minutes | `30m` |
| `hotwaterMaxTemp` | Upper hot water target limit in °C, where temperature control is supported | `70` |
| `hotwaterMinTemp` | Lower hot water target limit in °C, where temperature control is supported | `30` |
| `humiditySensor` | Enable a separate humidity sensor on supported thermostats | `false` |
| `logHotWaterEvents` | Log Heat Link hot water requests and boost, heating activity and target changes | Inherits global setting |
| `logMotionEvents` | Log supported camera, doorbell and Nest Protect motion events | Inherits global setting |
| `logThermostatEvents` | Log thermostat mode and target temperature changes, including their source | Inherits global setting |
| `modernCamera` | Use experimental HEVC streaming and recording on an iOS 27 home. Restart after changing this option | `false` |
| `maxStreams` | Maximum simultaneous live views for this camera or doorbell (1–4); HKSV is separate | Inherits global setting |
| `motionCooldown` | How long motion remains active after the latest event | `30s` |
| `name` | Optional label to help identify this device entry | — |
| `serialNumber` | Serial number of the device these settings apply to | — |

Duration options accept strings such as `"60s"`, `"30m"` or `"1h"`. Plain numeric strings are interpreted as seconds. Camera motion and doorbell cooldowns are limited to 0–300 seconds. Hot water temperature limits are numeric values in °C, without a unit suffix (for example `70`). After rounding to the nearest 0.5°C, the minimum must be lower than the maximum. If the limits in `config.json` are equal or reversed, Heat Link uses 30–70°C.

### Home Settings

Under **Homes**, select a home tile to enable weather information, configure Home/Away logging or exclude devices in that home. Opening a tile leaves your configuration unchanged. If discovery finds no homes or fails, select **Add home** and enter the name manually. Homes with the same name share these settings, including across accounts. If editing `config.json`, add an entry to `"homes"` using the home's name from Nest or Google Home. Capitalisation and spaces at the start or end of the name are ignored.

| Name                 | Description                                                                                    | Default                 |
| -------------------- | ---------------------------------------------------------------------------------------------- | ----------------------- |
| `elevation` | Weather station elevation in metres above sea level, from 0 to 8848 | `0` |
| `name` | Home name from Nest/Google Home | Required |
| `exclude` | Exclude devices in this home unless explicitly included by a device override | Inherits global setting |
| `weather` | Enable a virtual weather station for this home | `false` |
| `logHomeAwayEvents` | Log Home/Away changes for this home | `true` |

## Support Policy

Support covers the official **`homebridge-nest-accfactory`** package maintained by **n0rt0nthec4t**, used with **Apple Home through Homebridge**. Integration with other smart home platforms is outside this project's scope.

For forks, renamed packages or modified versions, contact their maintainer. These versions are not endorsed or supported here. If the same problem occurs with the official package in a supported Homebridge installation, you can report it in [this repository](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory).

### Supported Environments

Supported environments include Homebridge installations running on common platforms such as Linux or macOS, as well as official container or image distributions such as **docker-homebridge**, **homebridge-vm-image**, and **homebridge-raspbian-image**.

> [!IMPORTANT]
> Platforms that bundle, modify, or wrap Homebridge, including **HOOBS**, **Home Assistant add-ons that bundle Homebridge**, and similar third party environments, are **not officially supported**. Issues specific to unsupported environments are outside the scope of this project.

### Reporting Issues

If you encounter a problem, please [raise an issue](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/issues) on the project's **GitHub repository**.

Before submitting an issue, please confirm that you are using the official **`homebridge-nest-accfactory`** package in a supported Homebridge environment.

> [!IMPORTANT]
> Bug reports require relevant, redacted logs. Reports without them may be closed.

Please include the following details:

- Your plugin and Homebridge versions, Node.js version and operating system.
- The affected account type (Nest, Google (Nest) or Google Home). For Google Home, indicate whether **Use Google Home API (experimental)** was enabled when the problem occurred.
- The affected device model and what you expected to happen.
- What happened instead and the steps needed to repeat the problem.
- Original log lines showing the problem and any errors. Remove credentials, cookies, tokens, sign in URLs, personal details and device identifiers before posting. A summary alone is insufficient.

For camera problems, include your FFmpeg and HAP-NodeJS versions, whether modern mode was active, and whether the problem affects local viewing, remote viewing, recordings or two-way audio. When testing this branch, include the Git commit because the package version may still show the previous beta.

<details>

<summary>Collecting extra logs for troubleshooting</summary>

Enable **Options → Diagnostics and Troubleshooting → Verbose logging**, restart Homebridge and reproduce the problem. For discovery issues, include the plugin logs from startup through discovery. If the plugin cannot start, include the Homebridge startup error.

For camera timing problems:

1. Turn on global `debug` in the plugin settings.
2. Turn on `ffmpegDebug` globally or for the affected camera.
3. Reproduce the problem, then close the live view or recording.
4. Include the `HomeKit requested` line if present. In modern mode this identifies the quality tier and encoder when a tier starts. Additional viewers can join an existing tier without another start message.
5. When the stream ends, include the `Media stream summary`, `Media timing`, `Media delivery` and `Media source` lines from the log. `Media source` counters cover the shared source session up to that point, including all viewers; its gap maxima measure time between complete frames emitted by the transport, before output scheduling.

Enable `supportDump` separately if requested for a Nest/Google account or device data problem. Turn these troubleshooting options off when finished. Support dumps hide sensitive API data, but other logs can still contain device names and identifiers. Check all logs before sharing them.

</details>

Feature requests and suggestions are welcome. Please keep in mind that Nest Accfactory is an independent open source project maintained in spare time.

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
