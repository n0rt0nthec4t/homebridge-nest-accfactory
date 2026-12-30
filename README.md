<p align="center">
  <a id="nest-accfactory"></a>
  <a href="https://n0rt0nthec4t.dev/homebridge-nest-accfactory"><img src="branding/readme/banner.png" width="100%" alt="Nest Accfactory — Your Nest devices. In Apple Home. A Homebridge plugin."></a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/homebridge-nest-accfactory?activeTab=versions"><img src="https://img.shields.io/npm/v/homebridge-nest-accfactory/latest?style=flat&logo=npm&logoColor=white&label=&color=%234CAF50" alt="npm latest"></a>
  <a href="https://www.npmjs.com/package/homebridge-nest-accfactory?activeTab=versions"><img src="https://img.shields.io/npm/v/homebridge-nest-accfactory/beta?style=flat&logo=npm&logoColor=white&label=&color=%23FF9800" alt="npm beta"></a>
  <a href="https://www.npmjs.com/package/homebridge-nest-accfactory?activeTab=versions"><img src="https://img.shields.io/npm/v/homebridge-nest-accfactory/alpha?style=flat&logo=npm&logoColor=white&label=&color=%239E9E9E" alt="npm alpha"></a>
  <a href="https://github.com/homebridge/plugins/wiki/Certified-by-Homebridge"><img src="https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/homebridge/plugins/latest/assets/badges/homebridge-nest-accfactory.json&style=flat&logo=homebridge&logoColor=white&label=" alt="Certified by Homebridge"></a>
</p>

<p align="center">
  <a href="https://www.buymeacoffee.com/n0rt0nthec4t"><img src="https://img.shields.io/badge/Buy_Me_a_Coffee-FFDD00?logo=buymeacoffee&logoColor=black" alt="Buy Me a Coffee"></a>
</p>

<p align="center">
  <a href="#getting-started">Get started</a> · <a href="#supported-devices">Devices</a> · <a href="#configuration">Sign in</a> · <a href="#cameras-and-doorbells">Cameras</a> · <a href="#additional-homekit-features">Features</a> · <a href="#configuration-reference">Settings</a> · <a href="#troubleshooting">Troubleshooting</a> · <a href="#support-policy">Support</a>
</p>

Connect your Nest thermostats, cameras, doorbells, smoke and carbon monoxide alarms and locks to **Apple Home** through Homebridge. Add multiple accounts, customise individual devices and record camera events with HomeKit Secure Video.

## Getting Started

### Requirements

| | Requirement | What you need |
| :---: | :--- | :--- |
| <img src="https://raw.githubusercontent.com/homebridge/branding/latest/logos/homebridge-color-round.svg" width="24" height="24" alt=""> | **Homebridge** | 2.6.0 or later within 2.x |
| <img src="https://nodejs.org/static/logos/nodejsHex.svg" width="24" height="24" alt=""> | **Node.js** | 22.x (22.20.0 or later), 24.x or 26.x, depending on your Homebridge version |
| <img src="homebridge-ui/public/icons/accounts.png" width="24" height="24" alt=""> | **Account** | A [Nest or Google account](#choosing-an-account-type) with access to your devices |
| <img src="https://ffmpeg.org/favicon.ico" width="24" height="24" alt=""> | **[FFmpeg](#ffmpeg)** | 8.0 or later for cameras, floodlight cameras and doorbells only |

Support for Node.js 22 ends on [**30 April 2027**](https://github.com/nodejs/Release#release-schedule).

### Installation

1. Install `homebridge-nest-accfactory` from the **Plugins** page in the Homebridge UI.
2. Open the plugin settings and add your [Google or Nest account credentials](#configuration).
3. For cameras, floodlights and doorbells, check that [FFmpeg is installed](#ffmpeg).
4. Save the configuration and restart Homebridge, or the plugin's child bridge if configured.
5. Pair Homebridge with Apple Home if needed. Follow the pairing instructions shown in the Homebridge UI.

## Supported Devices

<table>
  <tbody>
    <tr>
      <td align="center" valign="top" width="33%">
        <img src="homebridge-ui/public/icons/thermostat-c.png" width="42" height="42" alt=""><br>
        <strong>Nest Thermostats</strong><br>
        Heating, cooling, fan control, temperature and humidity
      </td>
      <td align="center" valign="top" width="34%">
        <img src="homebridge-ui/public/icons/camera.png" width="42" height="42" alt=""><img src="homebridge-ui/public/icons/doorbell.png" width="42" height="42" alt=""><br>
        <strong><a href="#cameras-and-doorbells">Cameras and Doorbells</a></strong><br>
        Live video, motion alerts, two-way audio and secure recording
      </td>
      <td align="center" valign="top" width="33%">
        <img src="homebridge-ui/public/icons/protect.png" width="42" height="42" alt=""><br>
        <strong>Nest Protect</strong><br>
        Smoke and CO alarms, plus motion where supported
      </td>
    </tr>
  </tbody>
  <tbody>
    <tr>
      <td align="center" valign="top">
        <img src="homebridge-ui/public/icons/heatlink.png" width="42" height="42" alt=""><br>
        <strong>Nest Heat Links</strong><br>
        Hot water boost and optional temperature control
      </td>
      <td align="center" valign="top">
        <img src="homebridge-ui/public/icons/sensor.png" width="42" height="42" alt=""><br>
        <strong>Nest Temperature Sensors</strong><br>
        Room temperature and active sensor selection
      </td>
      <td align="center" valign="top">
        <img src="homebridge-ui/public/icons/lock.png" width="42" height="42" alt=""><br>
        <strong>Nest × Yale Locks</strong><br>
        Check status, lock or unlock your door
      </td>
    </tr>
  </tbody>
  <tbody>
    <tr>
      <th colspan="3" align="center"><a id="virtual-accessories"></a><a id="additional-features"></a>Additional Features</th>
    </tr>
  </tbody>
  <tbody>
    <tr>
      <td align="center" valign="top">
        <img src="homebridge-ui/public/icons/weather.png" width="42" height="42" alt=""><br>
        <strong>Weather</strong><br>
        Local weather for each home
      </td>
      <td align="center" valign="top">
        <img src="homebridge-ui/public/icons/homeaway.png" width="42" height="42" alt=""><br>
        <strong>Home/Away</strong><br>
        Occupancy status for each home
      </td>
      <td align="center" valign="top">
        <img src="branding/readme/device-history.png" width="42" height="42" alt=""><br>
        <strong><a href="#additional-homekit-features">Device History</a></strong><br>
        View device history in the Eve app
      </td>
    </tr>
  </tbody>
</table>

The features available in Apple Home and other compatible HomeKit apps depend on your device model and account integration. Nest Accfactory does not add devices from other manufacturers through Google Home.

> [!IMPORTANT]
> If you still manage a camera or doorbell in the Nest app, [transfer it to Google Home](https://support.google.com/googlehome/answer/13038234?hl=en) before upgrading. You may already see live video in Google Home even if the transfer is incomplete.

> [!WARNING]
> Google ended online support for 1st and 2nd generation Nest Learning Thermostats on 25 October 2025. These models are no longer supported by this plugin, but can still be controlled directly on the thermostat. [Learn more](https://support.google.com/googlehome/answer/16233096).

## Configuration

### Choosing an Account Type

Choose how you sign in, then follow the instructions for your account type.

| Account type | When to choose this option | Authentication credentials |
| :--- | :--- | :--- |
| **[Google Home](#google-home-account)** (v1.0.0 betas only) | You prefer the macOS sign-in helper | Refresh Token and optional Device ID |
| **[Google (Nest)](#google-account)** | You sign in to the Nest website using a Google account | Issue Token URL and Cookie |
| **[Nest (unmigrated)](#nest-account)** | You still sign in using an original Nest account | Access Token |

<a id="credential-handling"></a>

> [!CAUTION]
> Authentication credentials should be treated as passwords. Never share them in GitHub issues, screenshots, logs or configuration examples.

For manual setup, see the [configuration example](#example-configuration).

<a id="google-home-account"></a>

### Google Home

Use the macOS sign-in helper to obtain a Google SSO refresh token. You need an Intel or Apple Silicon Mac running **macOS 14 or later** for this step only. Homebridge can run on a different machine, including a Raspberry Pi or Linux server.

#### Obtaining Your Credentials

1. Download the **universal DMG** from [GitHub Releases](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/releases/tag/mac-sign-in-v0.1.1).
2. Open the disk image and run the following command in Terminal:

   ```sh
   "/Volumes/Nest Accfactory Sign-in/nest-sign-in"
   ```

3. Sign in using the Google account associated with your Google Home devices.
4. Copy the **Refresh Token** and **Device ID**, then [connect your account](#connecting-your-account). Keep the disk image mounted until the command finishes.

Use the Device ID from the helper when possible. If omitted, the plugin generates one. Browser `oauth_token` cookies and Android master tokens are unsupported.

The [sign-in helper](tools/macos-sign-in/README.md) is a separate download and requires neither Node.js nor Xcode. If your credentials expire, run it again and [update your account](#updating-an-existing-account).

#### Experimental Google Home API

Google Home sign-in uses the default integration unless you enable **Use Google Home API (experimental)**.

Leave this setting off unless you want to try the experimental API for device discovery and control. Available devices and features may differ between integrations.

<a id="google-account"></a>

### Google (Nest)

If you sign in to the Nest web app with Google, use Safari’s Web Inspector to collect your Issue Token URL and Cookie.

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

Continue to [Connecting Your Account](#connecting-your-account). If your credentials expire, repeat these steps in Safari and [update your existing account](#updating-an-existing-account).

> [!WARNING]
> Do not sign out of [home.nest.com](https://home.nest.com), as this will invalidate your authentication credentials.

<a id="nest-account"></a>

### Nest (unmigrated)

If you use an original Nest Account that has not been migrated to Google, you will need to obtain an Access Token from the Nest web app.

#### Obtaining Your Credentials

1. Go to [home.nest.com](https://home.nest.com) and select **Sign in with Nest**.
2. After signing in, open [home.nest.com/session](https://home.nest.com/session).
3. Find the first `access_token` near the beginning of the JSON response and copy its value. Ignore any later entries with the same name.

> [!TIP]
> **Example Nest response**
>
> In this example, `XXX` stands for the token to copy. Your token is usually a long string beginning with `b`.
>
> ```json
> {"2fa_state":"enrolled","access_token":"XXX"}
> ```

Continue to [Connecting Your Account](#connecting-your-account) once you have your credentials.

> [!WARNING]
> Do not sign out of [home.nest.com](https://home.nest.com), as this will invalidate your authentication credentials.

<a id="settings-ui-and-connection-checks"></a>

### Connecting Your Account

1. Under **Accounts**, select **Connect account**.
2. Choose your account type and enter the credentials obtained above.
3. Select **Check connection** to verify the credentials. A green check icon indicates a successful check.
4. Enter a name to identify your account.
5. Select **Add account**, then **Save** to apply your configuration.

<a id="reconnecting-your-account"></a>

### Updating an Existing Account

Select **Edit** for the account, replace or update its credentials and use **Check connection** to verify them. Select **Apply account**, then **Save**.

You can verify an existing account at any time using **Check connection**. The connection status reflects the most recent check. Checking the connection is recommended, but is not required before applying changes.

### Discovering Homes and Devices

Select **Refresh homes and devices** to update the **Homes** and **Devices** tabs for your enabled accounts.

You can also add homes and devices manually before running discovery or if discovery is unsuccessful. See [Device Overrides](#device-overrides) and [Home Settings](#home-settings) for further details.

### Multiple Accounts

Add each account separately using its own credentials. You can mix account types. To skip one temporarily, set `exclude` on that [account](#account-settings).

<a id="homekit-secure-video-hksv"></a>

## Cameras and Doorbells

Nest Accfactory supports live video, two-way audio and HomeKit Secure Video (HKSV) for compatible Nest cameras, floodlight cameras and doorbells. You can also control the floodlight on supported models and receive doorbell alerts and HomePod chimes.

> [!IMPORTANT]
> Cameras and doorbells must have been set up in the Google Home app or [transferred from the Nest app](https://support.google.com/googlehome/answer/13038234?hl=en). The computer running Homebridge also needs [FFmpeg 8.0 or later](#ffmpeg).

[FFmpeg](#ffmpeg) · [Recording](#setting-up-recording) · [Modern HomeKit](#modern-homekit) · [Doorbell chimes](#doorbell-rings-and-quiet-time) · [Video problems](#video-and-recordings)

### Camera Modes

**Standard HomeKit** is enabled by default. **Modern HomeKit** is an experimental option that requires [newer versions of Apple’s operating systems](#modern-homekit).

| Feature | Standard HomeKit | Modern HomeKit |
| :--- | :---: | :---: |
| **Mode** | Default | Experimental |
| **Video codec** | `H.264` | `HEVC (H.265)` |
| **Live video** | Supported | Supported |
| **Recording** | HomeKit Secure Video (HKSV) | HomeKit Secure Video 3 (HKSV3) |
| **Live view session limits** | Configurable (1–4) | Managed by HAP |
| **Hardware acceleration** | Off by default | On by default when available |

Choose a mode globally or override it [for an individual camera](#individual-device-settings). For example, you can try Modern HomeKit on one camera while the others stay on Standard HomeKit.

HomeKit video modes are based on the camera's aspect ratio. Changing video quality in the Google Home app does not change the advertised resolutions or require a Homebridge restart. The actual source resolution can vary during a stream.

### FFmpeg

FFmpeg handles live video, recording and two-way audio. The plugin checks the installed build automatically and reports missing components in the Homebridge log.

> [!IMPORTANT]
> **FFmpeg 8.0 or later** is required. Prebuilt versions are available from [ffmpeg-for-homebridge](https://github.com/homebridge/ffmpeg-for-homebridge). For a custom build, check the requirements below.

<details>
<summary><strong>Required FFmpeg codecs, demuxers and protocols</strong></summary>

| Component | Requirement |
| :--- | :--- |
| **Video encoder** | `libx264` |
| **Audio encoders** | `libfdk_aac`, `libopus` |
| **Video decoder** | `h264` |
| **Demuxers** | `nut`, `sdp` |
| **Input protocols** | `pipe`, `udp`, `rtp` |
| **Output protocols** | `pipe`, `udp`, `rtp`, `srtp` |
| **Modern HomeKit cameras** | Additionally, `libx265` or a supported hardware `HEVC` encoder |

</details>

#### Custom FFmpeg Path

If the plugin cannot find FFmpeg, set `ffmpegPath` to the executable, its folder (such as `/opt/homebrew/bin`) or a command name (such as `ffmpeg`). For manual setup, add `ffmpegPath` to your existing `options` in `config.json`.

```json
{
    "options": {
        "ffmpegPath": "/usr/local/bin/ffmpeg"
    }
}
```

### Setting Up Recording

1. Set up a compatible home hub and an eligible iCloud+ plan using [Apple's setup guide](https://support.apple.com/guide/icloud/mm7c90d21583/icloud).
2. Turn on motion detection in the Google Home app so the camera can trigger recordings.
3. In Apple Home, choose when to record while you're home or away. Select any motion or specific events such as people, animals, vehicles or packages. Apple Home uses its own video analysis to identify these events.

<a id="using-modern-homekit-experimental"></a>

### Modern HomeKit

Before enabling this experimental mode, check all three requirements.

| Component | Required support |
| :--- | :--- |
| **Camera** | A microphone |
| **Homebridge host** | FFmpeg with a usable HEVC encoder |
| **Home hubs and viewing devices** | Version 27 or later of the applicable Apple operating system |

> [!WARNING]
> Save important clips before switching modes. Earlier clips may disappear from the timeline. Modern HomeKit recording can increase CPU usage and shorten camera battery life.

#### Switching Modes

Enable **Modern HomeKit cameras (experimental)** globally or **Modern HomeKit (experimental)** per camera, then restart Homebridge.

Enabling Modern HomeKit in the settings turns on **Video hardware acceleration** when available. You can turn it off afterwards. The plugin checks the encoder before use and falls back to software encoding where supported.

If the plugin cannot configure Modern HomeKit for a camera, it automatically falls back to Standard HomeKit and logs a warning.

To return a camera to Standard HomeKit, turn off Modern HomeKit for that device and restart Homebridge. If clips stop appearing, see [recording after a mode change](#after-switching-modes).

### Doorbell Rings and Quiet Time

Doorbell presses trigger alerts in Apple Home unless Quiet Time is active in the Nest or Google Home app.

The physical indoor chime setting does not affect Apple Home notifications, Apple TV doorbell alerts or HomePod chimes.

HomePod chimes must be enabled separately in Apple Home. Open the doorbell accessory's settings, select **Chime on HomePod** and enable the speakers you want to use.

See [Apple's HomePod settings guide](https://support.apple.com/guide/homepod/apde6dc8093d/homepod) for more information.

<a id="custom-homekit-characteristics"></a>

## Additional HomeKit Features

Compatible HomeKit apps such as [Eve](https://www.evehome.com/en-us/eve-app) provide access to additional device information, controls and history beyond what Apple Home displays.

- **Eco Mode:** Enable manual Eco mode or turn Eco mode off on supported thermostats.
- **Active Temperature Sensor:** Choose whether the thermostat uses its internal temperature sensor or a paired Nest Temperature Sensor to control heating and cooling. Enable this setting on the sensor you want to use. Turning it off on the selected remote sensor returns control to the thermostat's internal sensor.
- **Device history:** View supported temperature, humidity, motion and other device history.
- **Replace By Date:** View a Nest Protect's replacement date. This value is read-only.

Availability and support for scenes and automations depend on your device, account integration and HomeKit app.

## Configuration Reference

Use the Homebridge settings UI for everyday changes. For manual configuration, edit the `NestAccfactory` entry in the `platforms` array of `config.json`.

[Example](#example-configuration) · [Accounts](#account-settings) · [Global options](#global-options) · [Devices](#device-overrides) · [Inheritance](#settings-inheritance) · [Homes](#home-settings)

| To change… | Edit in Homebridge | JSON key |
| :--- | :--- | :--- |
| Sign-in or API selection | Accounts | [`accounts`](#account-settings) |
| Defaults and diagnostics | Devices → Global defaults or Options | [`options`](#global-options) |
| One home’s weather or exclusions | Homes | [`homes`](#home-settings) |
| One device’s settings | Devices | [`devices`](#device-overrides) |

### Example Configuration

Keep only the accounts you use. Replace the sample credentials, home names and serial numbers with your own. If you already have a platform entry, update it in place.

> [!CAUTION]
> Your account credentials grant access to your devices. Remove them before sharing any configuration.

<details>
<summary><strong>Show the full platform entry for all three account types</strong></summary>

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
        },
        {
            "name": "Google Home",
            "type": "googlehome",
            "refreshToken": "<google-home-refresh-token>",
            "deviceId": "12345678-1234-4567-89ab-123456789abc",
            "useHomeGraph": false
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

### Account Settings

Add one entry to `accounts` for each account. Use only the credentials for your [account type](#choosing-an-account-type). For [Google Home](#google-home-account) (v1.0.0 betas only), replace the example `deviceId` with the one from the sign-in helper or omit the field.

| Setting | Description |
| :--- | :--- |
| `name` | Label used to identify an account |
| `type` | `nest` for an unmigrated Nest account, `google` for Google (Nest) or `googlehome` for Google Home |
| `access_token` | Access Token for a Nest account |
| `issueToken` | Issue Token URL for a Google (Nest) account |
| `cookie` | Cookie for a Google (Nest) account |
| `refreshToken` | Required for Google Home sign-in. Use the Refresh Token from the sign-in helper. |
| `deviceId` | Optional Google Home Device ID in UUID format. The plugin generates one if omitted. |
| `useHomeGraph` | Google Home only. Set to `true` to use the [experimental Google Home API](#experimental-google-home-api) for device discovery and control. The default is `false` (Protobuf). |
| `exclude` | Temporarily skip this account |
| `fieldTest` | Use Nest's test service; leave off unless specifically required |

See the [credential handling warning](#credential-handling) before sharing configuration examples.

### Global Options

In the UI, event logging defaults are under **Devices → Global defaults → Event logging**. Verbose logging, video processing logs and support dumps remain under **Options → Diagnostics and Troubleshooting**.

Place global settings under `options`. The [individual device settings](#individual-device-settings) table lists which defaults you can override.

<details>
<summary><strong>Global options and defaults</strong></summary>

| Setting | Description | Default |
| :--- | :--- | :---: |
| `debug` | Show detailed plugin logs for troubleshooting; separate from Homebridge's debug setting | `false` |
| `eveHistory` | Provide device history in the Eve app where supported | `true` |
| `exclude` | Exclude all devices from Apple Home | `false` |
| `ffmpegDebug` | Collect camera troubleshooting details; also enable `debug` to see the logs | `false` |
| `ffmpegHWAccel` | Use hardware acceleration for camera video when supported by your system | `true` for Modern HomeKit, otherwise `false` |
| `ffmpegPath` | Location of FFmpeg. Leave unset for automatic detection | Automatic detection |
| `ffmpegTranscode` | Transcode live video for compatibility. Increases CPU usage | `false` |
| `logHotWaterEvents` | Log Heat Link hot water requests and boost, heating activity and target changes unless overridden per device | `false` |
| `logMotionEvents` | Log supported camera, doorbell and Nest Protect motion events unless overridden per device | `true` |
| `logThermostatEvents` | Log thermostat mode and target temperature changes with their source unless overridden per device | `false` |
| `maxStreams` | Maximum simultaneous live views per Standard HomeKit camera (1–4). Modern HomeKit uses HAP’s session limits. | `2` |
| `modernCamera` | Enable [Modern HomeKit cameras (experimental)](#modern-homekit) for supported cameras | `false` |
| `supportDump` | Log Nest/Google device data to help investigate a problem | `false` |

</details>

> [!NOTE]
> Use `supportDump` when requested for troubleshooting. These dumps hide sign-in details, personal information, network addresses and camera URLs. Other logs can still include device names and identifiers, so check them before sharing.

### Device Overrides

Add an entry to `devices` for each serial number you want to customise. Other devices continue to inherit their defaults.

#### Discovery and Editing

Select **Refresh homes and devices** to update discovery for enabled accounts, including while editing an account. Under **Devices**, select a tile to open a discovered device, including virtual Weather and Home/Away devices. Opening an editor leaves your configuration unchanged. Editing a setting creates or updates an override.

When no devices have been discovered, you can manually add a device using its serial number. Serial numbers are not case sensitive.

Device discovery may take a few moments, and some devices may not appear immediately. Existing overrides are retained even if a device is temporarily unavailable. Discovering devices does not change your saved configuration.

Device names shown in the settings are provided by Nest or Google. You can also assign a description to an override for easier identification. This does not change the device's name in Apple Home.

#### Validation

If invalid input prevents saving, select **Review setting** to open the affected editor and focus the field. If a device is no longer available, refresh discovery or use **Discard invalid input** to clear unfinished values.

Use one override per device serial number and one per home name. Matching ignores case and surrounding whitespace. The settings UI flags duplicates and requires you to correct or remove them before saving. If duplicates exist in `config.json`, the plugin logs a warning at startup and uses the first matching entry.

#### Settings Inheritance

By default, devices inherit applicable home and global settings. Changing a setting creates an explicit override for that device. A subtle outline marks controls with an explicit device override, even when the value matches the inherited default.

For devices on enabled accounts, the plugin checks `exclude` in this order and uses the first explicit value.

| Priority | Setting | Falls back to |
| :---: | :--- | :--- |
| **1** | Device override | Home setting |
| **2** | Home setting | Global setting |
| **3** | Global setting | `false` (included) |

Set `exclude` to `true` to hide a device or `false` to include it even if its home or the global setting excludes it. Weather stations also require **Weather** to be enabled for their home.

Motion, thermostat and hot water event logging inherit the global setting directly unless overridden for the device.

> [!TIP]
> Hover over a setting to see whether it uses a home setting, a global default, a built-in default or an explicit override.

#### Individual Device Settings

**Cameras and doorbells**

Leave cooldowns blank to use the defaults. Set a duration from 0 to 300 seconds to override them. See [camera modes](#camera-modes) before changing video settings.

**Thermostats**

Choose a supported fan duration or keep the device default. Enable **Thermostat change logging** to see requests from Apple Home and Homebridge Accessories, plus mode and target changes reported by Nest or Google. When disabled, these messages are suppressed even in debug logs. Errors and warnings remain visible.

**Heat Links**

The Devices tab shows only supported hot water controls. Heating-only links stay hidden. If capabilities are unknown, both boost and temperature settings remain available. Saved overrides are retained.

- Boost durations are 30 minutes (default), 1 hour or 2 hours. Compatible models accept temperature limits in 0.5°C steps.
- Set **Hot water change logging** on the Heat Link to log requests and changes to boost, heating activity and supported targets. Like thermostat logging, this inherits the global setting and defaults to off.
- Add missing hardware details such as `heatLinkSerialNumber` to the **parent thermostat** entry. Set hot water controls on the **Heat Link** entry itself.

<details>
<summary><strong>Device overrides and defaults</strong></summary>

| Setting | Description | Default |
| :--- | :--- | :---: |
| `doorbellCooldown` | Time between doorbell press events | `60s` |
| `eveHistory` | Provide device history in the Eve app where supported | Inherits global setting |
| `exclude` | Exclude this device; explicit `false` can include it despite a home/global exclusion | Inherits home/global setting |
| `fanDuration` | Thermostat fan runtime, rounded to a supported Nest preset | Reported by device |
| `ffmpegDebug` | Collect camera troubleshooting details; also enable global `debug` to see the logs | Inherits global setting |
| `ffmpegHWAccel` | Use hardware acceleration for camera video when supported by your system | Inherits the global preference if set, otherwise follows the camera’s video mode |
| `ffmpegTranscode` | Transcode live video for compatibility. Increases CPU usage | Inherits global setting |
| `heatLinkSerialNumber` | Physical Heat Link serial number used when missing to identify the hardware and its capabilities; set on the parent thermostat entry in JSON | Reported by device |
| `heatLinkSoftwareVersion` | Heat Link firmware version to use when missing; set on the parent thermostat entry in JSON | Reported by device |
| `hotwaterBoostTime` | Heat Link hot water boost duration, rounded to 30, 60 or 120 minutes | `30m` |
| `hotwaterMaxTemp` | Upper hot water target limit in °C, where temperature control is supported | `70` |
| `hotwaterMinTemp` | Lower hot water target limit in °C, where temperature control is supported | `30` |
| `humiditySensor` | Enable a separate humidity sensor on supported thermostats | `false` |
| `logHotWaterEvents` | Log Heat Link hot water requests and boost, heating activity and target changes | Inherits global setting |
| `logMotionEvents` | Log supported camera, doorbell and Nest Protect motion events | Inherits global setting |
| `logThermostatEvents` | Log thermostat mode and target temperature changes, including their source | Inherits global setting |
| `maxStreams` | Maximum simultaneous live views in Standard HomeKit mode (1–4). Ignored in Modern HomeKit mode. | Inherits global setting |
| `modernCamera` | Enable [Modern HomeKit (experimental)](#modern-homekit) for this device or set `false` to use `H.264` | Inherits global setting |
| `motionCooldown` | How long motion remains active after the latest event | `30s` |
| `name` | Optional label to help identify this device entry | — |
| `serialNumber` | Serial number of the device these settings apply to | — |
| `temperatureSensor` | Enable a separate sensor for the thermostat's built-in temperature, unaffected by the active remote sensor | `false` |

</details>

#### Durations and Temperature Limits

- Use strings such as `"60s"`, `"30m"` or `"1h"`. A numeric string without a unit means seconds.
- Enter hot water limits as numbers in °C, without a unit suffix. After rounding to the nearest 0.5°C, the minimum must be lower than the maximum. Equal or reversed limits in `config.json` restore the 30–70°C range.

### Home Settings

Under **Homes**, select a home tile to enable weather information, configure Home/Away logging or exclude devices in that home. Opening a tile leaves your configuration unchanged. If discovery finds no homes or fails, select **Add home** and enter the name manually. Homes with the same name share these settings, including across accounts. If editing `config.json`, add an entry to `"homes"` using the home's name from Nest or Google Home. Capitalisation and spaces at the start or end of the name are ignored.

| Setting | Description | Default |
| :--- | :--- | :---: |
| `elevation` | Weather station elevation in metres above sea level, from 0 to 8848 | `0` |
| `name` | Home name from Nest/Google Home | Required |
| `exclude` | Exclude devices in this home unless explicitly included by a device override | Inherits global setting |
| `weather` | Enable a virtual weather station for this home | `false` |
| `logHomeAwayEvents` | Log Home/Away changes for this home | `true` |

## Troubleshooting

Start with the symptom you can reproduce. Change one setting at a time and repeat the same check before collecting logs.

[Sign-in](#sign-in) · [Discovery](#missing-devices) · [Settings](#settings-will-not-save) · [Video](#video-and-recordings) · [Logs](#collecting-logs) · [Report an issue](#reporting-an-issue)

### Sign-in

In **Accounts**, choose **Edit** and select **Check connection**. The status shows the last check. Run it again after replacing credentials.

| If you use… | Check first |
| :--- | :--- |
| **[Google Home](#google-home-account)** | Obtain a fresh Refresh Token and matching Device ID with the macOS helper. Leave **Use Google Home API (experimental)** off while checking the default integration. |
| **[Google (Nest)](#google-account)** | Capture the Issue Token URL and Cookie from the same Safari request. Check for `SIDCC=` in the Cookie. |
| **[Nest](#nest-account)** | Copy the first `access_token` from the session response. This method is for unmigrated accounts. |

[Apply the updated account](#updating-an-existing-account), save and restart Homebridge or the child bridge. Signing out of the Nest web app invalidates credentials captured there.

### Missing Devices

1. Confirm the device is visible to the selected account in Nest or Google Home. Check that the account is enabled in Homebridge.
2. Select **Refresh homes and devices**. If discovery is incomplete, keep your saved overrides and try again after checking the connection.
3. If the device appears in settings but is missing from Apple Home, check [exclusion settings](#settings-inheritance) and confirm the correct bridge is paired.

| Symptom | What to check |
| :--- | :--- |
| **Camera shows a warning triangle** | Open the device tile for instructions on transferring the camera from the Nest app to Google Home. You can keep your existing HomeKit pairing. |
| **Heat Link or temperature limits missing** | Heating-only links are hidden. Temperature controls require a compatible Heat Link. Check the [parent thermostat override](#individual-device-settings) for wired models. |
| **Weather station missing** | Enable **Weather** for the [matching home](#home-settings) and check its exclusions. |

### Settings Will Not Save

Select **Review setting** to find the invalid field. Check for duplicate home names or device serial numbers, then verify [durations and temperature limits](#durations-and-temperature-limits). If a device is unavailable, refresh discovery or use **Discard invalid input** to clear unfinished values.

### Video and Recordings

| Symptom | First check |
| :--- | :--- |
| **Live view fails** | Check the Homebridge startup log for [FFmpeg requirements](#ffmpeg) and confirm the camera works in Google Home. |
| **Live view works but clips are missing** | Check motion detection, your home hub, iCloud+ plan and [recording settings](#setting-up-recording) for both home and away. |
| **Camera stays in Standard HomeKit** | Check the startup warning and [Modern HomeKit requirements](#modern-homekit). |
| **Doorbell alerts or HomePod chimes are missing** | Check [Quiet Time and speaker selection](#doorbell-rings-and-quiet-time). |
| **Video pauses or audio drifts** | Collect [camera timing logs](#camera-timing) for one affected session. |

<a id="recording-and-mode-switching-troubleshooting"></a>

#### After Switching Modes

- If live video will not start after switching to Standard HomeKit, quit Apple Home and reopen it.
- Switching to Standard HomeKit clears the camera's recording upload credentials. When you return to Modern HomeKit, your home hub must supply new credentials. If new clips are missing, check that **Stream & Record** is enabled in Apple Home and restart Homebridge once more.
- **Standard HomeKit** logs `Recording completed` when the recording session ends normally. The plugin cannot confirm the upload separately.
- **Modern HomeKit** logs `Recording uploaded` with the clip duration once the upload finishes. The debug message `Recording session ended` can appear before the upload finishes. Apple Home may still need time to show the clip.

### Collecting Logs

> [!CAUTION]
> Before sharing logs or screenshots, remove passwords, tokens, cookies, sign-in URLs, names, device identifiers and other private details.

Enable **Options → Diagnostics and Troubleshooting → Verbose logging**, restart Homebridge and reproduce the problem. For discovery issues, include the plugin logs from startup through discovery. If the plugin cannot start, include the Homebridge startup error.

<a id="camera-timing"></a>
<a id="support-dumps"></a>

<details>
<summary><strong>Camera timing and support dumps</strong></summary>

**Camera timing**

1. Turn on global `debug` in the plugin settings.
2. Turn on `ffmpegDebug` globally or for the affected camera.
3. Reproduce the problem, then close the live view or recording.
4. Include any `Live video skip` or `WebRTC video gap` messages around the problem and the `Media stream summary` when the output stops. A Modern HomeKit recording stream can stay active after you close live view.

**Support dumps**

Enable `supportDump` only when requested for account or device data problems. Review the output before sharing it, even when sensitive fields have been redacted. Turn off troubleshooting options after collecting the relevant logs.

</details>

## Support Policy

Support covers the official **`homebridge-nest-accfactory`** package maintained by **n0rt0nthec4t**, used with **Apple Home through Homebridge**. Integration with other smart home platforms is outside this project's scope.

For forks, renamed packages or modified versions, contact their maintainer. These versions are not endorsed or supported here. If the same problem occurs with the official package in a supported Homebridge installation, you can report it in [this repository](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory).

### Supported Environments

Supported environments include Homebridge installations running on common platforms such as Linux or macOS, as well as official container or image distributions such as **docker-homebridge**, **homebridge-vm-image**, and **homebridge-raspbian-image**.

> [!IMPORTANT]
> Platforms that bundle, modify, or wrap Homebridge, including **HOOBS**, **Home Assistant add-ons that bundle Homebridge**, and similar third-party environments, are **not officially supported**. Issues specific to unsupported environments are outside the scope of this project.

<a id="reporting-an-issue"></a>

### Reporting Issues

If [troubleshooting](#troubleshooting) doesn’t resolve the problem, [open a GitHub issue](https://github.com/n0rt0nthec4t/homebridge-nest-accfactory/issues). For a suspected vulnerability, use the [security reporting guidance](CONTRIBUTING.md#security).

> [!IMPORTANT]
> Bug reports require relevant, redacted logs. Reports without them may be closed.

Please include the following details:

- Your plugin and Homebridge versions, Node.js version and operating system.
- The affected account type (Nest, Google (Nest) or Google Home). For Google Home, indicate whether **Use Google Home API (experimental)** was enabled when the problem occurred.
- The affected device model and what you expected to happen.
- What happened instead and the steps needed to repeat the problem.
- Original log lines showing the problem and any errors. Remove credentials, cookies, tokens, sign-in URLs, personal details and device identifiers before posting. A summary alone is insufficient.

For camera problems, also include your FFmpeg version and whether the problem affects live view, recordings or two-way audio.

Feature requests and suggestions are welcome. Please keep in mind that Nest Accfactory is an independent open source project maintained in spare time.

## Development and Contributions

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup, test commands and contribution guidelines, including what automated checks can and cannot verify.

When distributing derived work, preserve applicable notices, acknowledge homebridge-nest-accfactory as the original project and clearly distinguish inherited code from subsequent changes.

See [Provenance and attribution](CONTRIBUTING.md#provenance-and-attribution) for further guidance.

## Disclaimer

Nest Accfactory is an independent open source project provided **"as is"**, without warranty of any kind, express or implied, including but not limited to warranties of merchantability or fitness for a particular purpose.

Nest Accfactory is not affiliated with or endorsed by Apple or Google. The author of this project shall not be held liable for any damages or issues arising from its use.

Apple, Apple Home and HomeKit are trademarks of Apple Inc. Google, Google Home and Nest are trademarks of Google LLC or its affiliates. Other trademarks belong to their respective owners.

The requirements table uses the [Homebridge](https://github.com/homebridge/branding), [Node.js](https://nodejs.org/en/about/branding) and [FFmpeg](https://ffmpeg.org/) logos to identify their respective projects. These marks belong to their owners.

The Google Nest logo, Google Home app icon and Nest app icon displayed in the account type selector are trademarks of Google LLC or its affiliates and identify the corresponding account types. These third-party brand assets are not covered by this project's Apache-2.0 licence. Their inclusion does not imply sponsorship, affiliation or endorsement.

Account selector artwork comes directly from the official [Google Home Google Play listing](https://play.google.com/store/apps/details?id=com.google.android.apps.chromecast.app), [Google Nest developer page](https://developers.google.com/home/smart-device-management), and [Nest Google Play listing](https://play.google.com/store/apps/details?id=com.nest.android). The downloaded PNG artwork is preserved unchanged; the UI only scales its display size.
