// HomeGraphAPI
// Part of homebridge-nest-accfactory
//
// Discovers one account's homes/devices and maintains their accepted source cache.
// Shares OAuth with AccountSession, owns its Foyer transport, and coordinates
// push updates with reconciliation polling. Device commands, preferences, weather,
// camera events and snapshot reads remain scoped to discovered account resources.
//
// onData accepts field deltas before the cache commits. Connection, token and
// device ownership checks prevent retired work from updating a replacement.
// GoogleHomePush owns receiver enrollment/recovery; this API owns state ingestion
// and optional persistence of that receiver's enrollment through HAP storage.
//
// Code version 2026.12.28
// Mark Hulskamp

// Define node.js modules
import { setTimeout, clearTimeout } from 'node:timers';
import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

// Define our modules
import { fetchWrapper } from '../fetchWrapper.js';
import GrpcTransport from './grpctransport.js';
import { getProtoType } from '../protobuf.js';
import { adjustTemperature, getResourceKey } from '../utils.js';
import GoogleHomePush from './homegraphpush.js';

// Define constants
import {
  ACCOUNT_TYPE,
  DATA_SOURCE,
  RESOURCE_KIND,
  DEVICE_TYPE,
  GOOGLE_HOME_FOYER_PREFIX,
  GOOGLE_HOME_CLIENT_ENVIRONMENT,
  GOOGLE_HOME_FOYER_ENDPOINTS,
  GOOGLE_HOME_APP_VERSION,
  GOOGLE_HOME_PREFERENCE_PAGE,
  GOOGLE_HOME_PREFERENCE_ITEM,
  GOOGLE_HOME_REFERER,
  GOOGLE_HOME_USER_AGENT,
  GOOGLE_HOME_HEATLINK_MODEL,
  THERMOSTAT_MIN_TEMPERATURE,
  THERMOSTAT_MAX_TEMPERATURE,
  HOTWATER_BOOST_TIMES,
  __dirname,
} from '../consts.js';

const POLL_INTERVAL = 2000;
const RECONCILE_INTERVAL = 30000;
const RETRY_INITIAL = 5000;
const RETRY_MAX = 60000;
const MAX_DEVICES = 500;
const HOMEGRAPH_TIMEOUT = 30000; // Large homes include third-party inventory in the same graph response.
const SNAPSHOT_TIMEOUT = 7000;
const SNAPSHOT_MAX_BYTES = 8 * 1024 * 1024;
const CAMERA_HISTORY_LIMIT = 100;
const CAMERA_EVENT_WINDOW = 15000;
const HUMIDITY_SETTINGS = ['humidifier_enabled', 'dehumidifier_enabled', 'target_humidity_humidifier', 'target_humidity_dehumidifier'];
const PREFERENCE_ITEM_LIMIT = 4096;
const PREFERENCE_SUBTITLE_LIMIT = 65536;
const PUSH_REFRESH_DELAY = 250;
const DEVICE_READ_CONCURRENCY = 4;
// Read each optional page separately. Only observed push categories invalidate
// a page. Locks have no known push signal, so reconcile confirmed settings.
const DEVICE_PREFERENCES = [
  {
    devices: [DEVICE_TYPE.CAMERA, DEVICE_TYPE.DOORBELL],
    page: GOOGLE_HOME_PREFERENCE_PAGE.CAMERA_AUDIO_SETTINGS,
    decode: readCameraAudioPreferences,
    property: 'cameraSettings',
    failure: 'HomeGraph camera audio preferences unavailable',
  },
  {
    devices: [DEVICE_TYPE.CAMERA, DEVICE_TYPE.DOORBELL],
    categories: ['deviceStatus'],
    page: GOOGLE_HOME_PREFERENCE_PAGE.CAMERA_VIDEO_SETTINGS,
    decode: readCameraVideoPreferences,
    property: 'cameraVideoSettings',
    failure: 'HomeGraph camera video preferences unavailable',
  },
  {
    devices: [DEVICE_TYPE.PROTECT],
    categories: ['modes'],
    page: GOOGLE_HOME_PREFERENCE_PAGE.PROTECT_SETTINGS,
    decode: readProtectPreferences,
    property: 'protectSettings',
    failure: 'HomeGraph Protect settings unavailable',
  },
  {
    devices: [DEVICE_TYPE.LOCK],
    page: GOOGLE_HOME_PREFERENCE_PAGE.LOCK_DEVICE_SETTINGS,
    decode: readLockPreferences,
    property: 'lockSettings',
    requiresIdentity: true,
    refreshInterval: 60000,
    failure: 'HomeGraph lock preferences unavailable',
  },
];
const SNAPSHOT_RETRY_INTERVAL = 60000; // Reuse the existing image after a capture resource limit.
const CAMERA_LOOKUP_REFRESH_INTERVAL = 5000; // Bound graph downloads when a camera ID is still absent.
const PREFERENCE_RETRY_INTERVAL = 60000; // Retry failed preference reads during reconciliation, at most once a minute.
const THERMOSTAT_STATUS_MODES = { 1: 'heat', 2: 'cool', 3: 'heatcool', 4: 'off', 5: 'eco' };
// Retain the thermostat and hot-water fields consumed by device mappings.
// Captions, opaque bytes and cloud Heat Link references are not accessory identity.
const THERMOSTAT_STATUS_FIELDS = [
  'deviceId',
  'mode',
  'availableModes',
  'ambientTemperatureC',
  'ambientHumidityPercent',
  'heatSetpointC',
  'coolSetpointC',
  'temperatureScale',
  'heating',
  'cooling',
  'ecoSetpoints',
  'targetTemperatureSetPointType',
  'hotWater',
];

// EnergyService baselines and typed pushes describe the same thermostat state.
// Validate both at one boundary and retain only fields consumed by device mappings.
function readThermostatStatus(status, deviceId) {
  if (
    status?.constructor !== Object ||
    status.deviceId !== deviceId ||
    (status.mode !== undefined && Number.isInteger(status.mode) !== true) ||
    (status.targetTemperatureSetPointType !== undefined && Number.isInteger(status.targetTemperatureSetPointType) !== true) ||
    (status.availableModes !== undefined &&
      (Array.isArray(status.availableModes) !== true ||
        status.availableModes.length > 32 ||
        status.availableModes.some((mode) => Number.isInteger(mode) !== true)))
  ) {
    return;
  }
  return structuredClone(
    Object.fromEntries(THERMOSTAT_STATUS_FIELDS.filter((key) => Object.hasOwn(status, key) === true).map((key) => [key, status[key]])),
  );
}

// Only use fields from the incoming message. Cached traits may predate the
// typed snapshot. Routine reads reconcile measurements and activity only.
function mergeThermostatTraitsIntoStatus(value, categories, { readingsOnly = false } = {}) {
  let status = value.thermostatStatus;
  let traits = categories?.find((category) => category.name === 'temperatureSetting')?.traits;
  if (status === undefined || traits === undefined) {
    return;
  }
  let fields = Object.fromEntries(traits.map((trait) => [trait.name, trait.value]));
  let mode = THERMOSTAT_STATUS_MODES[status.mode];
  let ambient = fields.ambientAirTemperatureC?.number;
  if (Number.isFinite(ambient) === true && ambient !== -9999) {
    status = { ...status, ambientTemperatureC: { value: ambient } };
  }
  // A single setpoint belongs only to its matching mode. Never infer a mode
  // change from a temperature or replace Eco limits with normal setpoints.
  if (readingsOnly === false && (fields.mode === undefined || fields.mode?.text === mode)) {
    let single = fields.thermostatTemperatureSetpointC?.number;
    let heat = mode === 'heat' ? single : mode === 'heatcool' ? fields.thermostatTemperatureSetpointLowC?.number : undefined;
    let cool = mode === 'cool' ? single : mode === 'heatcool' ? fields.thermostatTemperatureSetpointHighC?.number : undefined;
    if (Number.isFinite(heat) === true && heat >= THERMOSTAT_MIN_TEMPERATURE && heat <= THERMOSTAT_MAX_TEMPERATURE) {
      status = { ...status, heatSetpointC: { value: heat } };
    }
    if (Number.isFinite(cool) === true && cool >= THERMOSTAT_MIN_TEMPERATURE && cool <= THERMOSTAT_MAX_TEMPERATURE) {
      status = { ...status, coolSetpointC: { value: cool } };
    }
  }
  let activity = fields.activeThermostatMode?.text;
  if (
    ['none', 'heat', 'cool'].includes(activity) === true &&
    ((status.heating === true) !== (activity === 'heat') || (status.cooling === true) !== (activity === 'cool'))
  ) {
    status = { ...status, heating: activity === 'heat', cooling: activity === 'cool' };
  }
  value.thermostatStatus = status;
}

// Technical-information HTML uses the same labels for a device and its paired
// Heat Link. Parse only bounded, validated fields; callers choose the model format
// appropriate to each block. Neither raw HTML nor app links leave this boundary.
function readTechnicalInformation(subtitle) {
  if (typeof subtitle !== 'string' || subtitle.length > PREFERENCE_SUBTITLE_LIMIT) {
    return;
  }
  let serial = subtitle.match(/(?:^|<br\s*\/?>)\s*Serial (?:no\.?|number)\s*[:：]\s*([a-z0-9]{1,128})\s*(?=<br\s*\/?>|$)/i)?.[1];
  if (serial === undefined) {
    return;
  }

  // Google emits ASCII and full-width label separators.
  return {
    serialNumber: serial.toUpperCase(),
    model: subtitle.match(/(?:^|<br\s*\/?>)\s*Model\s*[:：]\s*([a-z0-9][a-z0-9._-]*)\s*(?=<br\s*\/?>|$)/i)?.[1],
    softwareVersion: subtitle.match(
      /(?:^|<br\s*\/?>)\s*Software(?: version)?\s*[:：]\s*(\d{1,4}(?:[.-]\d{1,4}){0,7})\s*(?=<br\s*\/?>|$)/i,
    )?.[1],
    wireless: /(?:^|<br\s*\/?>)\s*Connection\s*[:：]\s*Wired and wireless\s*(?=<br\s*\/?>|$)/i.test(subtitle),
  };
}

// Index each bounded page once. Matches retain duplicates and ancestor ownership;
// sections preserve sibling order for the thermostat/Heat Link identity pairing.
function indexPreferencePage(response, deviceId) {
  // GetUserPreferences returns repeated roots; the shared item tree also supports
  // the single-root shape used by preference write responses and older fixtures.
  let roots = Array.isArray(response?.item) === true ? response.item : response?.item === undefined ? [] : [response.item];
  let page = {
    items: new Map(),
    sections: [],
    rootMatches:
      roots.length <= PREFERENCE_ITEM_LIMIT &&
      roots.every((item) => {
        let owner = item?.itemRef?.associatedId?.value;
        return owner === undefined || owner === deviceId;
      }),
  };
  let count = roots.length;
  if (count > PREFERENCE_ITEM_LIMIT) {
    return page;
  }

  let pending = roots.map((item) => ({ items: [item], owner: item?.itemRef?.associatedId?.value }));
  while (pending.length > 0) {
    let { items, owner } = pending.pop();
    let section = [];
    for (let item of items) {
      if (item === undefined || item === null) {
        continue;
      }
      let children = Array.isArray(item.subitems) === true ? item.subitems : [];
      count += children.length;
      if (count > PREFERENCE_ITEM_LIMIT) {
        // Discard the entire index: accepting an earlier match could hide a
        // duplicate or conflicting owner beyond the traversal limit.
        page.items.clear();
        page.sections.length = 0;
        return page;
      }
      let entry = { item, owner, children };
      section.push(entry);
      let id = item.itemRef?.id;
      if (id !== undefined) {
        // Item IDs identify settings, not unique occurrences. Readers must see
        // every occurrence so they can reject ambiguity instead of taking the last.
        if (page.items.has(id) !== true) {
          page.items.set(id, []);
        }
        page.items.get(id).push(entry);
      }
      if (children.length > 0) {
        // Children can omit their association. Carry the nearest explicit owner
        // so a setting nested under another device cannot appear unscoped.
        pending.push({ items: children, owner: item.itemRef?.associatedId?.value ?? owner });
      }
    }
    page.sections.push(section);
  }

  // The work stack visits separate roots in reverse. Keep the original order
  // for sliders whose markers are delivered as top-level siblings.
  page.roots = roots;
  return page;
}

// Keep the reported selection and markers without assuming a temperature scale.
function readHotWaterPreferences(page, deviceId) {
  if (page.rootMatches !== true) {
    return;
  }
  let owned = ({ item, owner }) =>
    (owner === undefined || owner === deviceId) &&
    (item.itemRef.associatedId === undefined || item.itemRef.associatedId?.value === deviceId);
  let sliders = (page.items.get(GOOGLE_HOME_PREFERENCE_ITEM.THERMOSTAT_HOT_WATER_TEMP_SEEK_BAR) ?? []).filter(owned);
  if (sliders.length > 1) {
    return;
  }
  let slider = sliders[0];
  let markerId = GOOGLE_HOME_PREFERENCE_ITEM.THERMOSTAT_HOT_WATER_TEMP_SEEK_BAR_MARKER;
  let markerItems = (page.items.get(markerId) ?? []).filter(owned).map(({ item }) => item);
  if (slider !== undefined) {
    // A different section can contain a separate scale. Prefer direct children,
    // otherwise accept only siblings of this slider in their original order.
    let group = slider.children;
    if (group.some((child) => child?.itemRef?.id === markerId) === false) {
      group = page.roots.includes(slider.item) === true
        ? page.roots
        : page.sections.find((section) => section.includes(slider) === true).map(({ item }) => item);
    }
    let allowed = new Set(markerItems);
    markerItems = group.filter((item) => allowed.has(item) === true);
  }

  if (slider === undefined && markerItems.length === 0) {
    return;
  }
  let selection = slider?.item.selected?.number;
  let markers = markerItems.slice(0, 128).map(({ selected, name, subtitle }) => {
    // Keep only complete temperature labels, never arbitrary preference text.
    let label = [selected?.text, name, subtitle].find((text) =>
      typeof text === 'string' && text.length <= 24 && /^\d{1,3}([.,]\d{1,2})? *°? *[CF]$/i.test(text) === true,
    );
    return {
      ...(Number.isInteger(selected?.number) === true ? { number: selected.number } : {}),
      ...(label !== undefined ? { temperatureLabel: label } : {}),
    };
  });
  return {
    ...(Number.isInteger(selection) === true ? { selection } : {}),
    markers,
    ...(markerItems.length > markers.length ? { truncated: true } : {}),
  };
}

function readProtectPreferences(page, deviceId) {
  let matches = page?.items.get(GOOGLE_HOME_PREFERENCE_ITEM.PROTECT_NIGHTLY_PROMISE);
  if (matches === undefined) {
    return;
  }

  let { item, owner } = matches[0];
  let itemOwner = item.itemRef.associatedId?.value;

  // Ambiguous ownership is a failed read, so callers retain their prior state
  // and apply their retry policy. A unique but unknown selection is handled below.
  if (matches.length !== 1 || (owner !== undefined && owner !== deviceId) || (itemOwner !== undefined && itemOwner !== deviceId)) {
    throw new Error('Ambiguous Protect preferences');
  }

  // Captured wire selections are 1=On and 2=Off; missing/unknown stays unknown.
  let state = item.selected?.state;
  return [1, 2].includes(state) === true ? { nightlyPromise: state } : {};
}

function readThermostatPreferences(page, deviceId) {
  let matches = page?.items.get(GOOGLE_HOME_PREFERENCE_ITEM.THERMOSTAT_HUMIDITY_SETTINGS);

  // Humidity is optional: invalid settings leave it unknown while allowing the
  // same page's independently validated device identity to be accepted.
  if (matches === undefined || matches.length !== 1) {
    return {};
  }
  let { item, owner } = matches[0];
  if (
    (owner !== undefined && owner !== deviceId) ||
    (item.itemRef.associatedId !== undefined && item.itemRef.associatedId?.value !== deviceId)
  ) {
    return {};
  }

  // Only a present humidity item without a settings link maps to no equipment;
  // missing or ambiguous items above must not manufacture that capability result.
  if (item.appLink === undefined || item.appLink === '') {
    return { humiditySettings: { type: 'none' } };
  }
  if (typeof item.appLink !== 'string' || item.appLink.length > 8192) {
    return {};
  }
  try {
    // This page exposes humidity settings through link parameters. Return only
    // validated values; links may contain private context and must not be cached.
    let parameters = new URL(item.appLink).searchParams;
    let type = parameters.get('type');
    if (type === 'none') {
      return { humiditySettings: { type } };
    }
    let enabled = parameters.get('enabled');
    let target = Number(parameters.get('humidity_level'));

    // These are equipment-specific target ranges, not the generic 0–100% range.
    // Enabled/target values do not establish whether the equipment is running.
    if (
      ['humidifier', 'dehumidifier'].includes(type) === true &&
      ['true', 'false'].includes(enabled) === true &&
      Number.isFinite(target) === true &&
      target >= (type === 'humidifier' ? 10 : 30) &&
      target <= (type === 'humidifier' ? 60 : 80)
    ) {
      return { humiditySettings: { type, enabled: enabled === 'true', target } };
    }
  } catch {
    // Malformed optional links remain unknown, without exposing their contents.
  }

  return {};
}

function readCameraAudioPreferences(page, deviceId) {
  let matches = page?.items.get(GOOGLE_HOME_PREFERENCE_ITEM.CAMERA_AUDIO_OUTPUT_VOLUME);
  if (matches === undefined || matches.length !== 1) {
    return {};
  }

  let { item, owner, children } = matches[0];
  // Slider metadata belongs to this volume item. Searching the whole page could
  // accidentally use the bounds of another audio control.
  let minimum = children.filter((child) => child?.itemRef?.id === GOOGLE_HOME_PREFERENCE_ITEM.SLIDER_MINIMUM);
  let maximum = children.filter((child) => child?.itemRef?.id === GOOGLE_HOME_PREFERENCE_ITEM.SLIDER_MAXIMUM);
  let level = item.selected?.number;

  // Accept only the captured scale and numeric oneof variant, including the
  // bounds' selections. Missing or contradictory variants must not become zero.
  if (
    (owner === undefined || owner === deviceId) &&
    (item.itemRef.associatedId === undefined || item.itemRef.associatedId?.value === deviceId) &&
    minimum.length === 1 &&
    minimum[0].selected?.number === 1 &&
    maximum.length === 1 &&
    maximum[0].selected?.number === 5 &&
    Number.isInteger(level) === true &&
    level >= 1 &&
    level <= 5 &&
    [item.selected, minimum[0].selected, maximum[0].selected].every(
      (selected) => ['state', 'text', 'field4Proto'].every((field) => selected[field] === undefined) === true,
    ) === true
  ) {
    // Captured scale 1–5 represents 20–100%; level 4 was independently matched
    // to the same camera's protobuf volume of 80. Other scales stay unknown.
    return { speakerVolume: level * 20 };
  }
  return {};
}

// These device-scoped radio choices were captured on page 50.
// Keep the same table for reading selections and building exclusive radio writes.
const CAMERA_VIDEO_SETTINGS = {
  media_quality: {
    premium: GOOGLE_HOME_PREFERENCE_ITEM.CAMERA_MEDIA_QUALITY_PREMIUM,
    optimised: GOOGLE_HOME_PREFERENCE_ITEM.CAMERA_MEDIA_QUALITY_OPTIMISED,
    low: GOOGLE_HOME_PREFERENCE_ITEM.CAMERA_MEDIA_QUALITY_LOW,
  },
  night_vision_mode: {
    auto: GOOGLE_HOME_PREFERENCE_ITEM.CAMERA_NIGHT_VISION_AUTO,
    on: GOOGLE_HOME_PREFERENCE_ITEM.CAMERA_NIGHT_VISION_ON,
    off: GOOGLE_HOME_PREFERENCE_ITEM.CAMERA_NIGHT_VISION_OFF,
  },
  status_led_brightness: {
    auto: GOOGLE_HOME_PREFERENCE_ITEM.CAMERA_STATUS_LED_AUTO,
    low: GOOGLE_HOME_PREFERENCE_ITEM.CAMERA_STATUS_LED_LOW,
    high: GOOGLE_HOME_PREFERENCE_ITEM.CAMERA_STATUS_LED_HIGH,
  },
};

function readCameraVideoPreferences(page, deviceId) {
  let settings = {};
  for (let [key, choices] of Object.entries(CAMERA_VIDEO_SETTINGS)) {
    let selected = [];
    let valid = page.rootMatches === true;
    for (let [value, id] of Object.entries(choices)) {
      let matches = page.items.get(id);
      let entry = matches?.[0];
      let state = entry?.item.selected?.state;
      if (
        matches?.length !== 1 ||
        (entry.owner !== undefined && entry.owner !== deviceId) ||
        (entry.item.itemRef.associatedId !== undefined && entry.item.itemRef.associatedId?.value !== deviceId) ||
        [1, 2].includes(state) !== true
      ) {
        valid = false;
      }
      if (state === 1) {
        selected.push(value);
      }
    }
    if (valid === true && selected.length === 1) {
      settings[key] = selected[0];
    }
  }
  return settings;
}

// Only the explicit time choices have units. Legacy Low/Medium/High levels
// and the SDK's autoRelockTime attribute use different representations.
const LOCK_TIMEOUT_SECONDS = new Map([
  [GOOGLE_HOME_PREFERENCE_ITEM.LOCK_AUTO_LOCK_OFF, 0],
  [GOOGLE_HOME_PREFERENCE_ITEM.LOCK_AUTO_LOCK_30_SECONDS, 30],
  [GOOGLE_HOME_PREFERENCE_ITEM.LOCK_AUTO_LOCK_2_MINUTES, 120],
  [GOOGLE_HOME_PREFERENCE_ITEM.LOCK_AUTO_LOCK_5_MINUTES, 300],
  [GOOGLE_HOME_PREFERENCE_ITEM.LOCK_AUTO_LOCK_10_MINUTES, 600],
]);

function readLockPreferences(page, deviceId) {
  let groups = page.items.get(GOOGLE_HOME_PREFERENCE_ITEM.LOCK_AUTO_LOCK_TIME);
  if (page.rootMatches !== true || groups?.length !== 1) {
    return;
  }
  let { item, owner, children } = groups[0];
  if ((owner !== undefined && owner !== deviceId) || (item.itemRef.associatedId?.value ?? owner) !== deviceId || children.length < 2) {
    return;
  }
  let seconds = undefined;
  let maximum = 0;
  for (let child of children) {
    let id = child?.itemRef?.id;
    let state = child?.selected?.state;
    let duration = LOCK_TIMEOUT_SECONDS.get(id);
    if (
      duration === undefined ||
      page.items.get(id)?.length !== 1 ||
      (child.itemRef.associatedId !== undefined && child.itemRef.associatedId?.value !== deviceId) ||
      (state !== 1 && state !== 2)
    ) {
      return;
    }
    // The highest listed choice is specific to this page, independent of the selection.
    maximum = Math.max(maximum, duration);
    if (state === 1) {
      if (seconds !== undefined) {
        return;
      }
      seconds = duration;
    }
  }
  return seconds === undefined ? undefined : { autoRelockSeconds: seconds, maxAutoRelockDurationSeconds: maximum };
}

function readIdentityPreferences(page, deviceId) {
  if (page.rootMatches !== true) {
    throw new Error('Unexpected technical-information device');
  }

  let details = {};
  for (let section of page.sections) {
    // The paired Heat Link is an unreferenced sibling block. Its association
    // cannot carry into another root or a nested section with similar captions.
    let thermostatSerial = undefined;
    for (let { item, children } of section) {
      let itemId = item.itemRef?.id;

      // Preserve the existing section-boundary rules, including settings items
      // which are interpreted separately rather than consumed as Heat Link text.
      if (
        deviceId !== undefined &&
        [GOOGLE_HOME_PREFERENCE_ITEM.PROTECT_NIGHTLY_PROMISE, GOOGLE_HOME_PREFERENCE_ITEM.CAMERA_AUDIO_OUTPUT_VOLUME].includes(itemId) ===
          true
      ) {
        continue;
      }
      if (
        itemId === GOOGLE_HOME_PREFERENCE_ITEM.FLOODLIGHT_SETTINGS &&
        typeof item.itemRef.associatedId?.value === 'string' &&
        item.itemRef.associatedId.value !== ''
      ) {
        // This reference identifies the separate light resource, not the camera.
        details.floodlightId = item.itemRef.associatedId.value;
      }
      if (
        itemId === GOOGLE_HOME_PREFERENCE_ITEM.TECHNICAL_INFORMATION ||
        itemId === GOOGLE_HOME_PREFERENCE_ITEM.TECHNICAL_INFORMATION_ALTERNATE
      ) {
        thermostatSerial = undefined;
        if (deviceId !== undefined && item.itemRef.associatedId !== undefined && item.itemRef.associatedId.value !== deviceId) {
          continue;
        }
        let information = readTechnicalInformation(item.subtitle);
        if (information === undefined) {
          continue;
        }
        let model = /^NEST_[A-Z0-9_]+\.\d{1,4}$/.test(information.model ?? '') === true ? information.model : undefined;
        details.technicalInformation ??= { serialNumber: information.serialNumber, ...(model !== undefined ? { model } : {}) };

        // Only an identified thermostat model with a Heat Link can anchor the
        // following block; matching text on another device is insufficient.
        if (
          typeof deviceId === 'string' &&
          itemId === GOOGLE_HOME_PREFERENCE_ITEM.TECHNICAL_INFORMATION &&
          /^NEST_[A-Z0-9_]*_WITH_HEAT_LINK\.\d{1,4}$/.test(model ?? '') === true
        ) {
          thermostatSerial = information.serialNumber;
        }
        continue;
      }
      if (itemId !== undefined || item.itemRef?.associatedId !== undefined || children.length > 0) {
        thermostatSerial = undefined;
      }
      if (thermostatSerial === undefined || typeof item.subtitle !== 'string' || item.subtitle.trim() === '') {
        continue;
      }
      let information = readTechnicalInformation(item.subtitle);
      if (details.heatLinkInformation === undefined && information?.wireless === true && information.serialNumber !== thermostatSerial) {
        let model = information.model?.length <= 64 ? information.model : undefined;
        details.heatLinkInformation = {
          serialNumber: information.serialNumber,
          ...(model !== undefined ? { model } : {}),
          ...(information.softwareVersion !== undefined ? { softwareVersion: information.softwareVersion } : {}),
        };
      }

      // A non-empty subtitle consumes the association even when it is invalid.
      thermostatSerial = undefined;
    }
  }
  return details;
}

export default class HomeGraphAPI {
  resources = new Map(); // Device records keyed by the account's Foyer UUIDs.
  homes = new Map(); // Home records keyed by the account's structure UUIDs.
  #options = {}; // Account session, current-token callback, logging and source-change consumer.
  #cameraLookup = undefined; // Account-owned lightweight discovery for Protobuf camera IDs.
  #connection = undefined; // Current transport, push receiver, cache commits and reconciliation timer.
  #pushEnrollment = undefined; // Private same-account enrollment, cleared on logout and explicit shutdown.

  constructor(options = {}) {
    this.#options = { ...options };
    this.#pushEnrollment = { uuid: options.uuid };
    try {
      let saved = options.pushStorage?.store?.getItem?.(options.pushStorage.key);
      if (saved !== undefined) {
        this.#pushEnrollment.state = saved?.version === 1 ? GoogleHomePush.restoreEnrollment(saved.state) : undefined;
        if (this.#pushEnrollment.state === undefined) {
          options.log?.debug?.('Ignoring invalid Google Home push enrollment');
        }
      }
    } catch {
      options.log?.debug?.('Unable to read Google Home push enrollment; starting fresh');
    }
    options.session?.on('disconnect', (refreshing) => {
      // First login announces credential replacement before any transport exists.
      if (refreshing !== true || this.#connection?.transport !== undefined || this.#cameraLookup !== undefined) {
        this.#stop(true, refreshing === true || this.#options.session.account?.allowRetry === true);
      }
    });
    // Resume only a client that was already started; authentication alone does not start discovery.
    options.session?.on('authorised', () => {
      if (this.#connection !== undefined) {
        this.connect().catch(() => options.log?.debug?.('Unable to resume HomeGraph API'));
      }
    });
  }

  // Repeated starts reuse discovery; refresh() coalesces starts still awaiting their first snapshot.
  async connect() {
    let connection = (this.#connection ??= {});
    if (connection.ready !== true) {
      await this.refresh();
    } else if ((await this.#prepare(connection)) !== true) {
      return false;
    }
    return this.#connection === connection && this.#token() !== undefined;
  }

  disconnect() {
    this.#stop();
  }

  // Retire callbacks before releasing transport resources. Session-driven stops retain
  // the intent to reconnect; an explicit disconnect clears it. Keep the last resource cache.
  #stop(reconnect = false, retainEnrollment = false) {
    this.#cameraLookup?.transport?.release();
    this.#cameraLookup = undefined;
    let connection = this.#connection;
    this.#connection = reconnect === true && connection !== undefined ? {} : undefined;
    clearTimeout(connection?.timer);
    for (let pending of connection?.pushRefreshes?.values() ?? []) {
      clearTimeout(pending.timer);
    }
    connection?.pushRefreshes?.clear();
    connection?.readyPreferences?.clear();
    connection?.push?.disconnect();
    for (let controller of connection?.snapshots ?? []) {
      controller.abort();
    }
    connection?.snapshots?.clear();
    connection?.transport?.release();
    if (retainEnrollment !== true) {
      // Logout and explicit shutdown retire credentials. Refresh and authentication
      // retries keep the same account's enrollment without its old socket/callbacks.
      this.#pushEnrollment = { uuid: this.#options.uuid };
    }
  }

  // Read credentials at request time so token renewal does not require rebuilding the client.
  #token() {
    let session = this.#options.session;
    if (session !== undefined && session.account.authorised !== true) {
      return;
    }
    let token = typeof this.#options.getAccessToken === 'function' ? this.#options.getAccessToken() : session?.account.oauth2;
    return typeof token === 'string' && token.trim() !== '' ? token.trim() : undefined;
  }

  // Share account authentication, but allocate and release this API's own Foyer transport.
  async #prepare(connection) {
    let session = this.#options.session;
    if (session !== undefined && (await session.connect()) !== true) {
      throw new Error('Unable to authenticate account');
    }
    if (this.#connection !== connection) {
      return false;
    }
    if (this.#token() === undefined) {
      throw new Error('HomeGraph requires an authorised account with Google OAuth credentials');
    }
    if (connection.transport === undefined) {
      let fieldTest = this.#options.session?.account.fieldTest ?? this.#options.fieldTest;
      connection.transport = createFoyerTransport({
        log: this.#options.log,
        uuid: this.#options.uuid,
        fieldTest,
        getAuthHeader: () => {
          let token = this.#token();
          return token === undefined ? '' : 'Bearer ' + token;
        },
      });
    }
    return true;
  }

  // Telemetry may replace a cache record while a command is pending. Only a
  // changed device/provider identity, type or home retires that command target.
  #isDeviceCurrent(id, resource) {
    let current = this.resources.get(id);
    return (
      resource !== undefined &&
      current !== undefined &&
      current.structureId === resource.structureId &&
      current.device.type === resource.device.type &&
      isDeepStrictEqual(current.device.id, resource.device.id) === true
    );
  }

  // All Foyer calls share credential, connection and response checks. Callers can
  // additionally bind a request to its device identity and a shorter deadline.
  async #request(connection, service, method, values, targetCurrent = () => true, options = {}) {
    let token = this.#token();
    let isCurrent = () =>
      connection !== undefined &&
      this.#connection === connection &&
      token !== undefined &&
      this.#token() === token &&
      targetCurrent() === true;
    if (isCurrent() !== true) {
      return;
    }
    // Preference writes require body context separately from the Foyer headers.
    // Apply it here so every settings page uses the same app version and time zone.
    if (service === 'UsersService' && method === 'SetUserPreferences') {
      values = {
        ...values,
        clientContext: {
          platform: 1,
          android: { appVersion: GOOGLE_HOME_APP_VERSION },
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        },
      };
    }
    let response = undefined;
    try {
      response = await connection.transport.command(GOOGLE_HOME_FOYER_PREFIX, service, method, values, options);
    } catch {
      if (isCurrent() !== true) {
        return;
      }
      throw new Error('HomeGraph ' + method + ' request failed');
    }

    // An access-token replacement also retires replies when no session event was used.
    if (isCurrent() !== true) {
      return;
    }
    if (response?.status !== 0 || response.data?.[0] === undefined) {
      let error = new Error('HomeGraph ' + method + ' request failed');
      // Only numeric protocol status leaves the transport boundary, never backend messages.
      error.status = Number.isInteger(response?.status) === true ? response.status : undefined;
      throw error;
    }
    return response.data[0];
  }

  // Initial discovery passes its staged resource; subsequent reads pass the
  // published resource. The caller supplies the appropriate ownership guard.
  async #readPreferencePage(connection, resource, pageCode, isCurrent) {
    // Keep one page per request: the tested device-information/audio combination
    // is rejected by Google despite pageCode being repeated in the wire schema.
    let response = await this.#request(
      connection,
      'UsersService',
      'GetUserPreferences',
      {
        structureId: resource.structureId,
        pageCode: [pageCode],
        uuid: { value: resource.id },
        clientContext: GOOGLE_HOME_CLIENT_ENVIRONMENT,
      },
      isCurrent,
    );

    // The index is temporary. Consumers cache decoded settings only.
    return response === undefined ? undefined : indexPreferencePage(response, resource.id);
  }

  // Discovery and push share one retry policy. Only reconciliation retries a
  // failed read, so repeated push notifications cannot bypass its deadline.
  async #readDevicePreference(connection, resource, rule, isCurrent) {
    let previous = resource.value[rule.property];
    try {
      let result = await this.#readPreferencePage(connection, resource, rule.page, isCurrent);
      if (result === undefined || isCurrent() !== true) {
        return;
      }
      if (rule.categories !== undefined && previous !== undefined && (result.rootMatches !== true || result.items.size === 0)) {
        return { settings: previous, nextRead: null };
      }
      let settings = rule.decode(result, resource.id);
      // Only poll a page once the device has returned a supported selection.
      if (rule.refreshInterval !== undefined && settings === undefined && previous === undefined) {
        return { settings: undefined, nextRead: null };
      }
      return { settings: settings ?? {}, nextRead: rule.refreshInterval === undefined ? null : Date.now() + rule.refreshInterval };
    } catch (error) {
      if (isCurrent() !== true) {
        return;
      }
      this.#options.log?.debug?.(rule.failure);
      // Invalid argument, permission denied and unimplemented are permanent
      // for this device identity. A new device or session starts fresh.
      if ([3, 7, 12].includes(error.status) === true) {
        return { settings: undefined, nextRead: Infinity };
      }
      return { settings: previous, nextRead: Date.now() + PREFERENCE_RETRY_INTERVAL };
    }
  }

  // Build discovery and traits together before publishing changes. A failed or retired
  // read leaves the previous complete snapshot available to GET and later comparisons.
  async refresh() {
    let connection = this.#connection;
    // Keep the polling run guard local, as in the protobuf Observe loop.
    let isCurrent = () => connection !== undefined && this.#connection === connection && this.#token() !== undefined;
    if (connection === undefined) {
      throw new Error('HomeGraph is disconnected');
    }

    // Manual refreshes and polling share one in-flight read instead of overlapping requests.
    if (connection.pending !== undefined) {
      return connection.pending;
    }
    clearTimeout(connection.timer);
    connection.pending = (async () => {
      if ((await this.#prepare(connection)) !== true) {
        return;
      }
      let token = this.#token();
      let updates = new Map();
      let statusUpdates = new Set();
      let preferenceUpdates = new Map();
      connection.readUpdates = updates;
      connection.statusUpdates = statusUpdates;
      connection.preferenceUpdates = preferenceUpdates;
      let refreshStatus = connection.statusRefresh === true;
      connection.statusRefresh = false;
      let succeeded = false;
      try {
        // Foyer omits these Nest types unless requested explicitly, even for an authorised home.
        let graph = await this.#request(
          connection,
          'StructuresService',
          'GetHomeGraph',
          {
            requestId: crypto.randomUUID(),
            deviceTypesToUnhideArray: [
              'DEVICE_TYPE_TOPAZ',
              'DEVICE_TYPE_KRYPTONITE',
              'DEVICE_TYPE_ANTIGUA',
              'DEVICE_TYPE_NEST_TAG',
              'DEVICE_TYPE_NEST_HEATLINK',
            ],
          },
          undefined,
          { timeout: HOMEGRAPH_TIMEOUT },
        );
        if (graph === undefined) {
          return;
        }

        // Devices can appear at home level and inside rooms. Merge repeated UUIDs
        // within one home, retaining room membership, and reject conflicting ownership.
        let homes = new Map();
        let resources = new Map();
        let addDevice = (device, structureId, roomId) => {
          // Linked integrations and Cast entries are outside this plugin's device
          // scope. Filter before identity checks, limits and subsequent trait reads.
          if (device?.id?.thirdPartyId?.idType?.startsWith('nest') !== true) {
            return;
          }
          let id = device?.id?.googleUuid;
          if (typeof id !== 'string' || id === '') {
            throw new Error('Invalid HomeGraph device identity');
          }
          let existing = resources.get(id);
          if (existing !== undefined) {
            if (existing.structureId !== structureId) {
              throw new Error('Conflicting HomeGraph device ownership');
            }
            existing.roomId ??= roomId;
            return;
          }
          if (resources.size >= MAX_DEVICES) {
            throw new Error('HomeGraph device limit exceeded');
          }
          let types = {
            THERMOSTAT: DEVICE_TYPE.THERMOSTAT,
            SENSOR: GOOGLE_HOME_HEATLINK_MODEL.test(device.hardware?.model ?? '') === true ? DEVICE_TYPE.HEATLINK : DEVICE_TYPE.TEMPSENSOR,
            LOCK: DEVICE_TYPE.LOCK,
            SMOKE_DETECTOR: DEVICE_TYPE.PROTECT,
            CAMERA: DEVICE_TYPE.CAMERA,
            DOORBELL: DEVICE_TYPE.DOORBELL,
          };
          let type = types[device.type?.replace('action.devices.types.', '')];
          resources.set(id, { id, structureId, roomId, device, metadata: { type }, source: DATA_SOURCE.HOMEGRAPH });
        };
        if (Array.isArray(graph.homes ?? []) !== true || Array.isArray(graph.unassignedDevices ?? []) !== true) {
          throw new Error('Invalid HomeGraph discovery response');
        }
        for (let home of graph.homes ?? []) {
          if (typeof home?.uuid !== 'string' || home.uuid === '' || homes.has(home.uuid) === true) {
            throw new Error('Invalid HomeGraph structure identity');
          }

          // Seed virtual weather discovery once per location. Accessory timers
          // refresh readings; ordinary graph reconciliation reuses accepted data.
          let previous = this.homes.get(home.uuid);
          if (previous?.weather !== undefined && isDeepStrictEqual(previous.address?.coordinates, home.address?.coordinates) === true) {
            home.weather = previous.weather;
          } else if (this.#options.discoveryOnly !== true) {
            try {
              let weather = await this.#getWeather(home.uuid, home);
              if (weather !== undefined) {
                home.weather = weather;
              }
            } catch {
              this.#options.log?.debug?.('HomeGraph weather unavailable; discovery retained');
            }
          }
          homes.set(home.uuid, home);
          for (let device of home.devices ?? []) {
            addDevice(device, home.uuid);
          }
          for (let room of home.rooms ?? []) {
            for (let device of room.devices ?? []) {
              addDevice(device, home.uuid, room.uuid);
            }
          }
        }

        // Preserve unassigned devices without inventing a home or room association.
        for (let device of graph.unassignedDevices ?? []) {
          addDevice(device);
        }

        // Discovery supplies identity and topology; GetTraits supplies current device state.
        let receivedTraits = new Map();
        if (resources.size > 0) {
          let response = await this.#request(connection, 'HomeControlService', 'GetTraits', {
            deviceIds: [...resources.keys()].map((uuid) => ({ uuid })),
          });
          if (response === undefined) {
            return;
          }
          if (response.device !== undefined && Array.isArray(response.device) !== true) {
            throw new Error('Invalid HomeGraph trait response');
          }
          for (let state of response.device ?? []) {
            let id = state?.uuid?.value;
            if (resources.has(id) !== true || receivedTraits.has(id) === true || Array.isArray(state.category ?? []) !== true) {
              throw new Error('Unexpected HomeGraph trait device');
            }
            let previous = this.#isDeviceCurrent(id, resources.get(id)) === true ? this.resources.get(id).traits : [];
            // An error-only reply supplies no replacement state. Preserve this
            // identity's traits while publishing that error.
            let categories = state.category ?? [];
            receivedTraits.set(id, categories);
            let errorOnly =
              categories.length === 1 &&
              categories[0]?.name === 'deviceStatus' &&
              categories[0].traits?.length === 1 &&
              categories[0].traits[0]?.name === 'error' &&
              typeof categories[0].traits[0].value?.text === 'string' &&
              categories[0].traits[0].value.text !== '';
            resources.get(id).traits = this.#mergeTraits(previous, categories, errorOnly === false);
          }
          if (receivedTraits.size !== resources.size) {
            // An omitted record says nothing about availability. Only reuse
            // traits for the same device in the same home, including its reported online state.
            for (let [id, resource] of resources) {
              if (receivedTraits.has(id) === false) {
                resource.traits = this.#isDeviceCurrent(id, resource) === true ? this.resources.get(id).traits : [];
              }
            }
          }
        }
        if (isCurrent() !== true || this.#token() !== token) {
          return;
        }
        for (let [id, home] of homes) {
          // Exclude linked-user records, credentials and response timestamps from source updates.
          let value = {
            home: {
              uuid: id,
              name: home.name,
              address: home.address,
              traits: home.traits,
              rooms: (home.rooms ?? []).map((room) => ({ uuid: room.uuid, name: room.name })),
            },
          };
          if (home.weather !== undefined) {
            value.home.weather = home.weather;
          }
          homes.set(id, value.home);
        }

        // Retire per-device read bookkeeping before carrying cached details forward.
        for (let id of connection.snapshotRetry?.keys() ?? []) {
          if (this.#isDeviceCurrent(id, resources.get(id)) !== true) {
            connection.snapshotRetry.delete(id);
          }
        }
        for (let id of connection.technicalRetry?.keys() ?? []) {
          if (resources.has(id) !== true) {
            connection.technicalRetry.delete(id);
          }
        }
        for (let resource of resources.values()) {
          let device = resource.device;
          resource.value = {
            googleHome: {
              id: device.id,
              displayName: device.displayName,
              type: device.type,
              traits: device.traits,
              hardware: device.hardware,
              names: device.names,
              otherIds: device.otherIds,
            },
            traits: resource.traits ?? [],
            attributes: device.attributes,
            structureId: resource.structureId,
            roomId: resource.roomId,
          };
          if (device.parentDevice !== undefined) {
            resource.value.googleHome.parentDevice = device.parentDevice;
          }
        }

        // Physical identity belongs to discovery, before consumers establish their
        // initial device baseline. Reuse accepted metadata for unchanged ownership.
        for (let resource of resources.values()) {
          if (this.#isDeviceCurrent(resource.id, resource) === true) {
            let previous = this.resources.get(resource.id);
            let value = previous.value;
            // Stage deadlines with the matching identity. A failed discovery
            // must not change the schedule owned by the committed snapshot.
            if (connection.ready === true && previous.preferenceSchedule !== undefined) {
              resource.preferenceSchedule = { ...previous.preferenceSchedule };
            }
            if (value.technicalInformation !== undefined) {
              resource.value.technicalInformation = value.technicalInformation;
            }
            if (value.heatLinkInformation !== undefined && resource.metadata.type === DEVICE_TYPE.THERMOSTAT) {
              resource.value.heatLinkInformation = value.heatLinkInformation;
            }

            // While push is unavailable the existing GetTraits reconciliation
            // resumes ownership, rather than masking it with an old typed snapshot.
            if (
              value.thermostatStatus !== undefined &&
              connection.pushReady !== false &&
              resource.metadata.type === DEVICE_TYPE.THERMOSTAT
            ) {
              resource.value.thermostatStatus = value.thermostatStatus;
              mergeThermostatTraitsIntoStatus(resource.value, receivedTraits.get(resource.id), { readingsOnly: true });
            }
            if (value.hotWaterPreferences !== undefined && resource.metadata.type === DEVICE_TYPE.THERMOSTAT) {
              resource.value.hotWaterPreferences = value.hotWaterPreferences;
            }
            if (value.humiditySettings !== undefined && resource.metadata.type === DEVICE_TYPE.THERMOSTAT) {
              resource.value.humiditySettings = value.humiditySettings;
            }
            if (value.floodlightId !== undefined) {
              resource.value.floodlightId = value.floodlightId;
            }
            for (let { devices, property } of DEVICE_PREFERENCES) {
              if (devices.includes(resource.metadata.type) === true && value[property] !== undefined) {
                resource.value[property] = value[property];
              }
            }
          }
        }

        // Complete identity and initial device state before publishing discovery.
        if ((await this.#refreshDeviceInformation(connection, resources, refreshStatus)) !== true) {
          return;
        }
        let accepted = await this.#commit(
          connection,
          () => {
            // A weather timer can finish while discovery is in flight.
            for (let [id, home] of homes) {
              let current = this.homes.get(id);
              if (current?.weather !== undefined && isDeepStrictEqual(current.address?.coordinates, home.address?.coordinates) === true) {
                home.weather = current.weather;
              }
            }

            // Apply push deltas accepted while this read was in flight. Only those
            // fields override the full response; unrelated poll changes still reconcile.
            for (let [id, categories] of updates) {
              let resource = resources.get(id);
              // Trait pushes belong to the accepted identity, just like typed
              // snapshots. A UUID reused or moved by this graph cannot inherit them.
              if (this.#isDeviceCurrent(id, resource) === true) {
                resource.traits = this.#mergeTraits(resource.traits, categories);
                resource.value.traits = resource.traits;
                mergeThermostatTraitsIntoStatus(resource.value, categories);
              }
            }
            for (let id of statusUpdates) {
              let resource = resources.get(id);

              // A push for the old device/home must not attach to a replacement
              // with the same routing UUID discovered by this read.
              if (this.#isDeviceCurrent(id, resource) === true) {
                // Keep trait pushes accepted after the full snapshot as well.
                resource.value.thermostatStatus = this.resources.get(id).value.thermostatStatus;
                if (resource.value.thermostatStatus.hotWater === undefined) {
                  delete resource.value.hotWaterPreferences;
                }
              }
            }
            for (let [id, rules] of preferenceUpdates) {
              let resource = resources.get(id);
              if (this.#isDeviceCurrent(id, resource) === true) {
                let latest = this.resources.get(id);
                for (let { page, property } of rules) {
                  resource.value[property] = latest.value[property];
                  resource.preferenceSchedule[page] = latest.preferenceSchedule[page];
                }
              }
            }
            return { homes, resources, graph };
          },
          () => isCurrent() === true && this.#token() === token,
        );
        if (accepted !== true) {
          return;
        }
        connection.ready = true;
        connection.retryDelay = undefined;
        succeeded = true;
      } finally {
        if (connection.readUpdates === updates) {
          connection.readUpdates = undefined;
        }
        if (connection.statusUpdates === statusUpdates) {
          connection.statusUpdates = undefined;
        }
        if (connection.preferenceUpdates === preferenceUpdates) {
          connection.preferenceUpdates = undefined;
        }

        // Schedule after completion so slow requests never accumulate polling work.
        this.#schedule(connection, succeeded);
      }
    })();
    try {
      return await connection.pending;
    } finally {
      connection.pending = undefined;
      await this.#syncPush(connection);
    }
  }

  // Polling remains the fallback while push is unavailable. A healthy receiver
  // reduces reads to reconciliation; failures retain the established retry backoff.
  #schedule(connection, succeeded = true) {
    clearTimeout(connection.timer);
    if (
      this.#connection !== connection ||
      this.#token() === undefined ||
      this.#options.poll === false ||
      this.#options.discoveryOnly === true
    ) {
      return;
    }
    connection.retryDelay = succeeded === true ? undefined : Math.min((connection.retryDelay ?? RETRY_INITIAL / 2) * 2, RETRY_MAX);
    connection.timer = setTimeout(
      () => {
        if (this.#connection !== connection || this.#token() === undefined) {
          return;
        }
        this.refresh().catch(() => this.#options.log?.debug?.('HomeGraph refresh failed; previous state retained'));
      },
      succeeded === true ? (connection.pushReady === true ? RECONCILE_INTERVAL : POLL_INTERVAL) : connection.retryDelay,
    );
    connection.timer.unref?.();
  }

  // Share one commit boundary between full reads and partial pushes. Network
  // requests stay outside this queue so MCS can continue delivering during a poll.
  async #commit(connection, update, isCurrent) {
    // Reject a failed batch to its caller, but let later batches use the queue.
    let pending = (connection.committing ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        if (isCurrent() !== true) {
          return false;
        }
        let next = update();
        let changes = [];
        // Compare only like resources. Homes and devices can share a native ID.
        let compareResource = (kind, resourceId, before, value) => {
          // Include removed buckets so the consumer can clear their old values.
          let fields = new Set([...Object.keys(before ?? {}), ...Object.keys(value)]);
          for (let key of fields) {
            if (isDeepStrictEqual(before?.[key], value[key]) === true) {
              fields.delete(key);
            }
          }
          if (fields.size > 0) {
            let patch = Object.fromEntries([...fields].map((key) => [key, value[key]]));
            let change = { resourceId, kind, value: structuredClone(patch), fields };

            // Use the existing home notification contract to resolve configured
            // exclusions by name, without source-specific handling in System.
            if (kind === RESOURCE_KIND.STRUCTURE && typeof value.home?.name === 'string') {
              change.home = {
                name: value.home.name,
                values: { homegraph_home_uuid: getResourceKey(this.#options.uuid, DATA_SOURCE.HOMEGRAPH, resourceId, kind) },
              };
            }
            changes.push(change);
          } else if (kind === RESOURCE_KIND.DEVICE) {
            // A changed retry deadline must commit even when the values match.
            let previous = this.resources.get(resourceId);
            if (isDeepStrictEqual(previous?.preferenceSchedule, next.resources.get(resourceId)?.preferenceSchedule) === true) {
              next.resources.set(resourceId, previous);
            }
          }
        };

        // Full reads publish homes before devices, then removals. A push only
        // compares its target and cannot remove unrelated resources.
        if (next.id === undefined) {
          for (let [id, home] of next.homes) {
            compareResource(RESOURCE_KIND.STRUCTURE, id, { home: this.homes.get(id) }, { home });
          }
        }
        let ids = next.id === undefined ? new Set([...this.resources.keys(), ...next.resources.keys()]) : [next.id];
        for (let id of ids) {
          let after = next.resources.get(id);
          if (after !== undefined) {
            let before = this.resources.get(id);
            compareResource(
              RESOURCE_KIND.DEVICE,
              id,
              before === undefined ? undefined : this.#notificationValue(before.value),
              this.#notificationValue(after.value),
            );
          }
        }
        if (next.id === undefined) {
          for (let id of this.homes.keys()) {
            if (next.homes.has(id) === false) {
              changes.push({ resourceId: id, kind: RESOURCE_KIND.STRUCTURE, remove: true, notify: true });
            }
          }
          for (let id of this.resources.keys()) {
            if (next.resources.has(id) === false) {
              changes.push({ resourceId: id, kind: RESOURCE_KIND.DEVICE, remove: true, notify: true });
            }
          }
        }

        // A full graph read confirms the snapshot boundary even for an empty
        // account. Push deltas never claim to complete initial discovery.
        if (
          (changes.length > 0 || (next.id === undefined && connection.discoveryNotified !== true)) &&
          (await this.#options.onData?.({
            source: DATA_SOURCE.HOMEGRAPH,
            changes,
            isCurrent,
            discoveryComplete: next.id === undefined,
          })) === false
        ) {
          throw new Error('HomeGraph resource batch was not accepted');
        }
        if (isCurrent() !== true) {
          return false;
        }
        this.homes = next.homes;
        this.resources = next.resources;
        if (next.id === undefined) {
          connection.discoveryNotified = true;
          for (let [key, pending] of connection.pushRefreshes ?? []) {
            if (pending.resource !== undefined && this.#isDeviceCurrent(pending.resource.id, pending.resource) !== true) {
              clearTimeout(pending.timer);
              connection.pushRefreshes.delete(key);
              connection.readyPreferences?.delete(key);
            }
          }
        }

        // Snapshot requests wait for accepted image updates from either push or polling.
        for (let [waiter, id] of connection.snapshotWaiters ?? []) {
          waiter(this.resources.get(id)?.traits);
        }

        // Discovery retires pending reads for removed, moved or replaced cameras.
        for (let [id, read] of next.id === undefined ? (connection.cameraEvents ?? []) : []) {
          let resource = this.resources.get(id);
          if (
            this.homes.has(read.home) !== true ||
            resource?.structureId !== read.home ||
            isDeepStrictEqual(resource?.value.googleHome?.id, read.identity) !== true
          ) {
            read.retired = true;
            connection.cameraEvents.delete(id);
          }
        }

        // Trait updates retain the graph reference; rebuild aliases only for a new inventory.
        if (connection.graph !== next.graph) {
          connection.cameraIds = indexCameraIds(next.graph);
          connection.graph = next.graph;
        }
        if (next.categories !== undefined && connection.readUpdates !== undefined) {
          let { id, categories } = next;
          connection.readUpdates.set(id, this.#mergeTraits(connection.readUpdates.get(id) ?? [], categories));
        }
        if (next.thermostatStatus !== undefined && connection.statusUpdates !== undefined) {
          connection.statusUpdates.add(next.id);
        }
        if (next.preference !== undefined && connection.preferenceUpdates !== undefined) {
          let rules = connection.preferenceUpdates.get(next.id) ?? new Set();
          rules.add(next.preference);
          connection.preferenceUpdates.set(next.id, rules);
        }
        return true;
      });
    connection.committing = pending;
    try {
      return await pending;
    } finally {
      if (connection.committing === pending) {
        connection.committing = undefined;
      }
    }
  }

  // Share burst timing and single-flight ownership for account reconciliation
  // and per-device preference reads. State payloads keep their ordered delivery.
  #queuePushRefresh(connection, { resource, page, isCurrent, read }) {
    if (isCurrent() !== true) {
      return;
    }

    // The account key is distinct from every numeric page and device pair.
    let key = resource === undefined ? connection : page + ':' + resource.id;
    let pending = (connection.pushRefreshes ??= new Map());
    let previous = pending.get(key);
    if (previous?.reading === true && previous.current() === true) {
      previous.again = true;
      return;
    }
    clearTimeout(previous?.timer);
    connection.readyPreferences?.delete(key);
    let slot = { resource, reading: false, again: false, timer: undefined, current: undefined };
    let current = () => pending.get(key) === slot && isCurrent() === true;
    slot.current = current;
    pending.set(key, slot);

    // Reset queued timers on each message; during a read, retain just one
    // follow-up request. Every completion can retire only its own slot.
    let run = async () => {
      if (current() !== true) {
        if (pending.get(key) === slot) {
          pending.delete(key);
        }
        return;
      }
      // Keep account reconciliation independent. A burst across many devices
      // can leave at most one waiting job per device and page.
      if (resource !== undefined) {
        if ((connection.preferenceReads ?? 0) >= DEVICE_READ_CONCURRENCY) {
          (connection.readyPreferences ??= new Map()).set(key, run);
          return;
        }
        connection.preferenceReads = (connection.preferenceReads ?? 0) + 1;
      }
      slot.reading = true;
      slot.again = false;
      try {
        await read(current);
      } catch {
        if (current() === true) {
          this.#options.log?.debug?.('HomeGraph push reconciliation failed; previous state retained');
        }
      } finally {
        slot.reading = false;
        if (resource !== undefined) {
          connection.preferenceReads--;
          while (connection.readyPreferences?.size > 0 && connection.preferenceReads < DEVICE_READ_CONCURRENCY) {
            let [nextKey, start] = connection.readyPreferences.entries().next().value;
            connection.readyPreferences.delete(nextKey);
            void start();
          }
        }
        if (slot.again === true && current() === true) {
          slot.timer = setTimeout(run, PUSH_REFRESH_DELAY);
        } else if (pending.get(key) === slot) {
          pending.delete(key);
        }
      }
    };
    slot.timer = setTimeout(run, PUSH_REFRESH_DELAY);
  }

  // Start for HomeGraph-enabled accounts or an owner-supplied receiver. Reconfigure
  // for discovery or token changes; the receiver owns startup and reconnect retries.
  async #syncPush(connection) {
    if (
      this.#connection !== connection ||
      connection.ready !== true ||
      this.#options.discoveryOnly === true ||
      this.#token() === undefined ||
      ((this.#options.session?.account?.type !== ACCOUNT_TYPE.GOOGLE_HOME || this.#options.session?.account?.useHomeGraph !== true) &&
        typeof this.#options.registerPush !== 'function')
    ) {
      return;
    }
    let ids = new Set(this.resources.keys());
    let deviceOwners = new Map(
      [...this.resources].map(([id, resource]) => [
        id,
        structuredClone({ home: resource.structureId, device: resource.device.id, type: resource.device.type }),
      ]),
    );
    let token = this.#token();
    if (
      connection.push !== undefined &&
      connection.pushToken === token &&
      isDeepStrictEqual(connection.pushIds, ids) === true &&
      isDeepStrictEqual(connection.pushDeviceOwners, deviceOwners) === true
    ) {
      return;
    }
    connection.push?.disconnect();
    connection.pushReady = undefined;
    connection.pushIds = ids;
    connection.pushDeviceOwners = deviceOwners;
    connection.pushToken = token;
    if (ids.size === 0) {
      connection.push = undefined;
      return;
    }
    let push = undefined;
    let isCurrent = () => this.#connection === connection && connection.push === push && this.#token() === token;
    push = new GoogleHomePush({
      uuid: this.#options.uuid,
      log: this.#options.log,
      transport: connection.transport,
      account: this.#options.session?.account,
      register: this.#options.registerPush,
      enrollmentState: this.#pushEnrollment,
      onEnrollment:
        this.#options.pushStorage === undefined
          ? undefined
          : (state) => {
              // Storage is synchronous. Retired registrations must not overwrite the
              // next receiver's enrollment, even when their network reply arrives late.
              if (isCurrent() !== true) {
                return;
              }
              try {
                if (state === undefined) {
                  this.#options.pushStorage.store.removeItemSync(this.#options.pushStorage.key);
                  return;
                }
                let saved = GoogleHomePush.restoreEnrollment(state);
                if (saved !== undefined) {
                  this.#options.pushStorage.store.setItemSync(this.#options.pushStorage.key, { version: 1, state: saved });
                }
              } catch {
                this.#options.log?.debug?.(
                  state === undefined
                    ? 'Unable to remove rejected Google Home push enrollment; continuing in memory'
                    : 'Unable to save Google Home push enrollment; continuing in memory',
                );
              }
            },
      onStatus: (ready) => {
        if (isCurrent() !== true) {
          return;
        }
        if (ready !== connection.pushReady) {
          this.#options.log?.debug?.(
            ready === true ? 'HomeGraph push active; polling reduced to reconciliation' : 'HomeGraph push unavailable; polling retained',
          );
        }
        connection.pushReady = ready;

        // Push availability changes polling cadence, not discovery retry backoff.
        if (connection.retryDelay === undefined) {
          this.#schedule(connection);
        }
      },
      onRefresh: (pushCurrent) =>
        this.#queuePushRefresh(connection, {
          isCurrent: () => isCurrent() === true && pushCurrent() === true,
          read: async (current) => {
            // An invalidation arriving during discovery needs a fresh read after
            // that older snapshot, rather than merely joining its pending promise.
            if (connection.pending !== undefined) {
              await connection.pending;
            }
            if (current() === true) {
              connection.statusRefresh = true;
              await this.refresh();
            }
          },
        }),
      onData: async (state, pushCurrent) => {
        let accepted = await this.#commit(
          connection,
          () => {
            let id = state.thermostatStatus?.deviceId ?? state.uuid?.value;
            let resource = this.resources.get(id);

            // Removed or unassigned foreign IDs never create resources through push.
            if (resource === undefined) {
              return { homes: this.homes, resources: this.resources, graph: connection.graph };
            }
            if (state.thermostatStatus !== undefined) {
              // Typed status replaces the thermostat snapshot, but only for the
              // device/home identity captured by this push subscription.
              if (
                resource.metadata.type !== DEVICE_TYPE.THERMOSTAT ||
                isDeepStrictEqual(deviceOwners.get(id), {
                  home: resource.structureId,
                  device: resource.device.id,
                  type: resource.device.type,
                }) !== true
              ) {
                throw new Error('Invalid thermostat push');
              }
              let snapshot = readThermostatStatus(state.thermostatStatus, id);
              if (snapshot === undefined) {
                throw new Error('Invalid thermostat push');
              }
              let resources = new Map(this.resources);
              let value = { ...resource.value, thermostatStatus: snapshot };
              if (snapshot.hotWater === undefined) {
                delete value.hotWaterPreferences;
              }
              resources.set(id, { ...resource, value });
              return { homes: this.homes, resources, graph: connection.graph, id, thermostatStatus: snapshot };
            }

            // All trait sources retain the subscription's device/home/type scope,
            // including cameras and locks whose UUID may remain unchanged.
            if (
              isDeepStrictEqual(deviceOwners.get(id), {
                home: resource.structureId,
                device: resource.device.id,
                type: resource.device.type,
              }) !== true
            ) {
              throw new Error('Invalid device push');
            }

            // Trait pushes are partial. Merge them into the cached categories,
            // then record accepted values so an older poll cannot overwrite them.
            let categories = this.#mergeTraits([], state.category);
            let traits = this.#mergeTraits(resource.traits, categories);
            let value = { ...resource.value, traits };
            mergeThermostatTraitsIntoStatus(value, categories);
            let resources = new Map(this.resources);
            resources.set(id, { ...resource, traits, value });
            let acceptedCategories = categories.map((category) => {
              let values = new Map(traits.find((item) => item.name === category.name).traits.map((trait) => [trait.name, trait]));
              return { ...category, traits: category.traits.map((trait) => values.get(trait.name)) };
            });
            return { homes: this.homes, resources, graph: connection.graph, id, categories: acceptedCategories };
          },
          () => isCurrent() === true && pushCurrent() === true,
        );
        // Invalidate on receipt, even if the direct trait merge produced no diff.
        let id = state.uuid?.value;
        let resource = this.resources.get(id);
        if (
          accepted !== true ||
          isCurrent() !== true ||
          pushCurrent() !== true ||
          typeof resource?.structureId !== 'string' ||
          isDeepStrictEqual(deviceOwners.get(id), {
            home: resource.structureId,
            device: resource.device.id,
            type: resource.device.type,
          }) !== true
        ) {
          return accepted;
        }
        for (let rule of DEVICE_PREFERENCES) {
          let { devices, categories, page, property } = rule;
          if (
            categories === undefined ||
            devices.includes(resource.metadata.type) !== true ||
            state.category?.some((category) => categories.includes(category.name) === true) !== true
          ) {
            continue;
          }
          this.#queuePushRefresh(connection, {
            resource,
            page,
            isCurrent: () => isCurrent() === true && pushCurrent() === true && this.#isDeviceCurrent(id, resource) === true,
            read: async (current) => {
              let target = this.resources.get(id);
              if (typeof target.preferenceSchedule?.[page] === 'number') {
                return;
              }
              let result = await this.#readDevicePreference(connection, target, rule, current);
              if (result === undefined) {
                return;
              }
              await this.#commit(
                connection,
                () => {
                  let latest = this.resources.get(id);
                  let resources = new Map(this.resources);
                  resources.set(id, {
                    ...latest,
                    value: { ...latest.value, [property]: result.settings },
                    preferenceSchedule: { ...latest.preferenceSchedule, [page]: result.nextRead },
                  });
                  return { homes: this.homes, resources, graph: connection.graph, id, preference: rule };
                },
                current,
              );
            },
          });
        }
        return accepted;
      },
    });
    connection.push = push;
    try {
      await push.connect([...ids]);
    } catch {
      // The receiver reports unavailable status and owns its next retry.
    }
  }

  // values contains shared setting names, e.g. { target_temperature: 21 }.
  // Success resolves without a value; SET does not mutate the committed cache.
  // AggregateError can mean partial cloud success; polling reconciles actual state.
  async set(resourceId, values) {
    let connection = this.#connection;
    let token = this.#token();
    let isCurrent = () => connection !== undefined && this.#connection === connection && token !== undefined && this.#token() === token;

    // Validate parameters before resource lookup or network work.
    // HomeGraph also accepts owner-supplied OAuth without an AccountSession.
    if (
      typeof resourceId !== 'string' ||
      resourceId.trim() === '' ||
      typeof values !== 'object' ||
      values === null ||
      Array.isArray(values) === true ||
      this.#token() === undefined
    ) {
      throw new Error('SET requires valid parameters and an authorised device account');
    }
    let id = resourceId;
    if (this.resources.has(id) !== true) {
      throw new Error('SET requires an available authorised device account');
    }

    // Commands depend on traits read by this connection's initial discovery.
    if (connection?.ready !== true || isCurrent() !== true) {
      throw new Error('Google Home command transport is unavailable');
    }

    // Bind the entire SET to its original identity, not just each individual RPC.
    // Keep using fresh telemetry between settings without adopting a replacement.
    let original = this.resources.get(id);
    let targetIdentity = {
      structureId: original.structureId,
      device: { type: original.device.type, id: structuredClone(original.device.id) },
    };
    let transactionCurrent = () => isCurrent() === true && this.#isDeviceCurrent(id, targetIdentity) === true;

    // Build protocol requests from the shared setting names.
    // Invalid values leave the request unset and reach one common rejection below.
    // Independent settings may partly succeed; report every failed setting.
    let failures = [];
    let appliedMode = undefined;
    let modeChangeFailed = false;
    // Apply mode changes before setpoints, regardless of the caller's property order.
    let settings = {
      ...(Object.hasOwn(values, 'eco_mode') === true ? { eco_mode: values.eco_mode } : {}),
      ...(Object.hasOwn(values, 'hvac_mode') === true ? { hvac_mode: values.hvac_mode } : {}),
      ...values,
    };

    // Setpoints use the observed unit. Change display units last so a combined
    // request needs no speculative cache update or separate conversion state.
    if (Object.hasOwn(settings, 'temperature_scale') === true) {
      delete settings.temperature_scale;
      settings.temperature_scale = values.temperature_scale;
    }
    for (let [key, value] of Object.entries(settings)) {
      try {
        if (transactionCurrent() !== true) {
          throw new Error('Google Home command target changed');
        }

        if (
          modeChangeFailed === true &&
          ['hvac_mode', 'target_temperature', 'target_temperature_low', 'target_temperature_high'].includes(key) === true
        ) {
          throw new Error('Thermostat mode change failed; dependent setting was not sent');
        }
        let resource = this.resources.get(id);
        let setting = await this.#buildSetting(id, key, value, values, resource, appliedMode, transactionCurrent);
        if (setting.skip === true) {
          continue;
        }
        let { request, service, method, targetId, targetCurrent } = setting;
        if (request === undefined) {
          throw new Error('Invalid or unsupported setting "' + key + '" for this device');
        }

        // State preconditions apply before dispatch. They must not reject an
        // acknowledgement when this command's own push changes that state.
        if (setting.beforeSend !== undefined && setting.beforeSend() !== true) {
          throw new Error('Google Home setting precondition changed');
        }

        let response = await this.#request(connection, service, method, request, targetCurrent);
        if (
          targetCurrent() !== true ||
          response?.constructor !== Object ||
          (response.device !== undefined && Array.isArray(response.device) !== true)
        ) {
          throw new Error('Google Home rejected setting');
        }

        // gRPC success may carry a device error/challenge. Never automatically
        // acknowledge a challenge or include backend details in the error.
        for (let state of response.device ?? []) {
          if (state?.uuid?.value !== targetId) {
            throw new Error('Unexpected Google Home setting response');
          }
          for (let category of state.category ?? []) {
            if (
              category?.name === 'deviceStatus' &&
              category.traits?.some(
                (trait) =>
                  ['error', 'challenge'].includes(trait?.name) === true && trait.value?.nullValue === undefined && trait.value?.text !== '',
              ) === true
            ) {
              throw new Error('Google Home rejected setting or requires a challenge');
            }
          }
        }

        // Later setpoints in this SET use the accepted mode while the observed cache
        // remains unchanged until ingestion confirms the device's state.
        if (key === 'hvac_mode' || key === 'eco_mode') {
          appliedMode = setting.mode;
        }
        // Push and reconciliation remain the authoritative state writers for Google Home
        // devices; accepted SETs do not fabricate observed state.
      } catch (error) {
        if (key === 'hvac_mode' || key === 'eco_mode') {
          modeChangeFailed = true;
        }
        failures.push(error);
      }
    }
    if (failures.length > 0) {
      // HomeKit logs the aggregate message only. Describe known statuses locally
      // so backend messages, response bodies and credentials stay out of the log.
      let messages = failures.map((error) => {
        if (error.status === GrpcTransport.STATUS.OK) {
          return error.message + ' - missing response data';
        }
        let name = Object.keys(GrpcTransport.STATUS).find((key) => GrpcTransport.STATUS[key] === error.status);
        if (name === undefined) {
          return error.message;
        }
        let reason = name.toLowerCase().replaceAll('_', ' ');
        if (error.status === GrpcTransport.STATUS.RESOURCE_EXHAUSTED) {
          reason = 'resource limit reached';
        } else if (error.status === GrpcTransport.STATUS.DEADLINE_EXCEEDED) {
          reason = 'request timed out';
        }
        return error.message + ' - ' + reason + ' (' + error.status + ')';
      });
      throw new AggregateError(failures, 'One or more Google Home API settings failed: ' + messages.join('; '));
    }
  }

  // Build one protocol request from a shared setting. set() owns execution/errors;
  // the returned target guard also protects commands routed through related devices.
  // beforeSend checks state the command itself can change; it is not an ACK guard.
  async #buildSetting(resourceId, key, value, values, resource, appliedMode, isCurrent) {
    let request = undefined;
    let beforeSend = undefined;
    let thermostatTraits = undefined;
    let targetId = resourceId;
    let service = 'HomeControlService';
    let method = 'UpdateTraits';
    let targetCurrent = () => isCurrent() === true && this.#isDeviceCurrent(resourceId, resource) === true;
    // Index the nested Foyer categories locally; their reported attributes describe
    // supported thermostat modes and temperature limits for this device.
    let traits = Object.fromEntries(
      (resource?.traits ?? []).map((category) => [
        category.name,
        Object.fromEntries((category.traits ?? []).map((trait) => [trait.name, trait.value])),
      ]),
    );
    // Use the same canonical view sent to device mappers, including newer typed
    // thermostat pushes. Command validation must not consult a stale trait mode.
    let state = this.#notificationValue({ ...resource.value, traits: resource.traits });
    let temperature = Object.fromEntries(
      Object.entries(state)
        .filter(([key]) => key.startsWith('temperatureSetting.') === true)
        .map(([key, value]) => [key.slice('temperatureSetting.'.length), value]),
    );
    let attributes = resource?.traits?.find((category) => category.name === 'temperatureSetting')?.attributes?.properties;
    let modes = state['attributes.temperatureSetting.availableThermostatModes']?.array?.values?.map((mode) => mode.text);
    let mode = appliedMode ?? temperature?.mode?.text;

    // Cases select protocol requests; set() executes them and reports partial failures.
    // Protect preferences and camera/lock controls each retain their own routing rules.
    switch (key) {
      case 'temperature_scale': {
        if (
          resource?.metadata?.type !== DEVICE_TYPE.THERMOSTAT ||
          typeof resource.structureId !== 'string' ||
          typeof value !== 'string' ||
          ['C', 'F'].includes(value.toUpperCase()) !== true
        ) {
          break;
        }
        service = 'UsersService';
        method = 'SetUserPreferences';
        // Verified C/F/C device preferences. Body client context is required in
        // addition to Foyer headers; select one radio option and clear its sibling.
        let units = [GOOGLE_HOME_PREFERENCE_ITEM.THERMOSTAT_TEMPERATURE_UNIT_C, GOOGLE_HOME_PREFERENCE_ITEM.THERMOSTAT_TEMPERATURE_UNIT_F];
        if (value.toUpperCase() === 'F') {
          units.reverse();
        }
        request = {
          structureId: resource.structureId,
          pageCode: GOOGLE_HOME_PREFERENCE_PAGE.THERMOSTAT_SETTINGS,
          deviceId: { uuid: resourceId },
          updates: units.map((id, index) => ({ itemRef: { id }, selected: { state: index + 1 } })),
        };
        break;
      }
      case 'ntp_green_led_enable': {
        if (resource?.metadata.type !== DEVICE_TYPE.PROTECT || typeof resource.structureId !== 'string' || typeof value !== 'boolean') {
          break;
        }
        if ([1, 2].includes(resource.value.protectSettings?.nightlyPromise) !== true) {
          break;
        }
        service = 'UsersService';
        method = 'SetUserPreferences';
        // Nightly Promise is a standalone selection on the Protect settings page.
        request = {
          structureId: resource.structureId,
          pageCode: GOOGLE_HOME_PREFERENCE_PAGE.PROTECT_SETTINGS,
          deviceId: { uuid: resourceId },
          updates: [{ itemRef: { id: GOOGLE_HOME_PREFERENCE_ITEM.PROTECT_NIGHTLY_PROMISE }, selected: { state: value === true ? 1 : 2 } }],
        };
        break;
      }
      case 'night_vision_mode':
      case 'status_led_brightness': {
        let choices = CAMERA_VIDEO_SETTINGS[key];
        if (
          [DEVICE_TYPE.CAMERA, DEVICE_TYPE.DOORBELL].includes(resource?.metadata?.type) !== true ||
          typeof resource.structureId !== 'string' ||
          typeof value !== 'string' ||
          Object.hasOwn(choices, value) !== true ||
          Object.hasOwn(choices, resource.value.cameraVideoSettings?.[key]) !== true
        ) {
          break;
        }
        service = 'UsersService';
        method = 'SetUserPreferences';
        request = {
          structureId: resource.structureId,
          pageCode: GOOGLE_HOME_PREFERENCE_PAGE.CAMERA_VIDEO_SETTINGS,
          deviceId: { uuid: resourceId },
          updates: Object.entries(choices).map(([choice, id]) => ({
            itemRef: { id }, selected: { state: choice === value ? 1 : 2 },
          })),
        };
        break;
      }
      case 'streaming_enabled': {
        if (
          [DEVICE_TYPE.CAMERA, DEVICE_TYPE.DOORBELL].includes(resource?.metadata?.type) !== true ||
          resource?.device?.id?.thirdPartyId?.idType?.startsWith('nest') !== true ||
          typeof traits.onOff?.onOff?.boolean !== 'boolean' ||
          typeof value !== 'boolean'
        ) {
          break;
        }

        // Camera power is a wrapped property; false must be sent explicitly.
        service = 'CameraService';
        method = 'UpdateCameraProperty';
        request = { hgsDeviceId: resourceId, properties: { streamingEnabled: { value } } };
        break;
      }
      case 'light_enabled':
      case 'light_brightness': {
        // The camera's preference link identifies the light; never send light commands
        // to the camera itself or to a similarly named device in another home/account.
        let light = this.resources.get(resource?.value?.floodlightId);
        let source = light?.device?.id?.thirdPartyId?.idType;
        let category = key === 'light_enabled' ? 'onOff' : 'brightness';
        let current = light?.traits?.find((entry) => entry.name === category)?.traits?.find((entry) => entry.name === category)?.value;
        if (
          resource?.metadata?.type !== DEVICE_TYPE.CAMERA ||
          typeof resource.structureId !== 'string' ||
          light?.structureId !== resource.structureId ||
          light?.device?.type !== 'action.devices.types.LIGHT' ||
          source?.startsWith('nest') !== true ||
          (key === 'light_enabled'
            ? typeof value !== 'boolean' || typeof current?.boolean !== 'boolean'
            : typeof value !== 'number' ||
              Number.isFinite(value) !== true ||
              value < 0 ||
              value > 100 ||
              typeof current?.number !== 'number')
        ) {
          break;
        }
        targetId = light.id;
        targetCurrent = () =>
          isCurrent() === true &&
          this.#isDeviceCurrent(resourceId, resource) === true &&
          this.#isDeviceCurrent(targetId, light) === true &&
          this.resources.get(resourceId)?.value.floodlightId === targetId;
        request = {
          request: [
            {
              deviceId: { uuid: targetId, internalId: { source } },
              categories: [
                { name: category, traits: [{ name: category, value: key === 'light_enabled' ? { boolean: value } : { number: value } }] },
              ],
            },
          ],
        };
        break;
      }
      case 'bolt_lock': {
        // UpdateTraits needs both the Foyer UUID and the device provider's original source ID.
        let source = resource?.device?.id?.thirdPartyId?.idType;
        if (
          resource?.metadata?.type !== DEVICE_TYPE.LOCK ||
          typeof value !== 'boolean' ||
          typeof traits.lockUnlock?.isLocked?.boolean !== 'boolean' ||
          typeof source !== 'string' ||
          source.trim() === ''
        ) {
          break;
        }
        request = {
          request: [
            {
              deviceId: { uuid: resourceId, internalId: { source } },
              categories: [{ name: 'lockUnlock', traits: [{ name: 'isLocked', value: { boolean: value } }] }],
            },
          ],
        };
        break;
      }

      // Sensor selection and thermostat controls use the thermostat as command target.
      case 'active_sensor': {
        let sensor = resource;
        let parent = undefined;
        if (typeof value !== 'boolean') {
          break;
        }

        // The thermostat selects its built-in sensor directly. Remote sensors
        // resolve exactly one parent from this account's explicit sensor list.
        if (sensor?.metadata?.type === DEVICE_TYPE.THERMOSTAT && value === true) {
          if (temperature?.activeThermostatTemperatureSensors?.array === undefined) {
            break;
          }
          parent = sensor;
        } else {
          if (sensor?.metadata?.type !== DEVICE_TYPE.TEMPSENSOR || typeof sensor.structureId !== 'string') {
            break;
          }
          let parents = [...this.resources.values()].filter((candidate) => {
            if (candidate.metadata?.type !== DEVICE_TYPE.THERMOSTAT || candidate.structureId !== sensor.structureId) {
              return false;
            }
            let known = candidate.traits
              ?.find((category) => category.name === 'temperatureSetting')
              ?.traits?.find((trait) => trait.name === 'knownThermostatTemperatureSensors')?.value?.array?.values;
            return (
              Array.isArray(known) === true &&
              known.some(
                (entry) =>
                  entry?.properties?.properties?.some((property) => property.name === 'sensorId' && property.value?.text === sensor.id) ===
                  true,
              )
            );
          });
          if (parents.length !== 1) {
            break;
          }
          parent = parents[0];
          let selected = parent.traits
            ?.find((category) => category.name === 'temperatureSetting')
            ?.traits?.find((trait) => trait.name === 'activeThermostatTemperatureSensors')?.value?.array?.values;
          if (Array.isArray(selected) !== true || (value === false && selected.some((entry) => entry.text === sensor.id) !== true)) {
            break;
          }

          // Turning off a selected remote sensor restores the parent's built-in
          // sensor. Recheck ownership/selection if ingestion replaces either record.
          targetCurrent = () =>
            isCurrent() === true &&
            this.#isDeviceCurrent(resourceId, sensor) === true &&
            this.#isDeviceCurrent(parent.id, parent) === true &&
            this.resources
              .get(parent.id)
              ?.traits?.find((category) => category.name === 'temperatureSetting')
              ?.traits?.find((trait) => trait.name === 'knownThermostatTemperatureSensors')
              ?.value?.array?.values?.some(
                (entry) =>
                  entry.properties?.properties?.some((property) => property.name === 'sensorId' && property.value?.text === resourceId) ===
                  true,
              ) === true;

          if (value === false) {
            // Off restores the built-in sensor only while this remote sensor is
            // still selected. A newer selection belongs to the later operation.
            beforeSend = () =>
              this.resources
                .get(parent.id)
                ?.traits?.find((category) => category.name === 'temperatureSetting')
                ?.traits?.find((trait) => trait.name === 'activeThermostatTemperatureSensors')
                ?.value?.array?.values?.some((entry) => entry.text === sensor.id) === true;
          }
        }
        let source = parent.device?.id?.thirdPartyId?.idType;
        if (typeof source !== 'string' || source.trim() === '') {
          break;
        }
        targetId = parent.id;
        request = {
          request: [
            {
              deviceId: { uuid: targetId, internalId: { source } },
              categories: [
                {
                  name: 'temperatureSetting',
                  traits: [
                    {
                      name: 'activeThermostatTemperatureSensors',
                      value: { array: { values: [{ text: value === true ? sensor.id : targetId }] } },
                    },
                  ],
                },
              ],
            },
          ],
        };
        break;
      }
      case 'hvac_mode':
      case 'eco_mode': {
        if (resource?.metadata?.type !== DEVICE_TYPE.THERMOSTAT || typeof value !== 'string') {
          break;
        }

        // Shared range/manual-Eco names map to Foyer heatcool/eco mode values.
        let requested = undefined;
        if (key === 'eco_mode') {
          if (value.toLowerCase() === 'off' && Object.hasOwn(values, 'hvac_mode') === true) {
            return { skip: true }; // The explicit normal-mode command exits Eco in the same operation.
          }
          requested = value.toLowerCase() === 'manual' ? 'eco' : value.toLowerCase() === 'off' && mode !== 'eco' ? mode : undefined;
          if (value.toLowerCase() === 'off' && mode === 'eco') {
            // Accepted typed snapshots include the normal setpoint type. Only
            // trait-only discovery needs an extra read before leaving Eco.
            let status = resource.value.thermostatStatus;
            if (status === undefined) {
              let response = await this.#request(
                this.#connection,
                'EnergyService',
                'GetThermostatStatus',
                { deviceId: resourceId },
                targetCurrent,
              );
              status = readThermostatStatus(response?.thermostatStatus, resourceId);
            }
            if (status === undefined) {
              throw new Error('Thermostat normal mode is unavailable');
            }

            // Restore the normal setpoint type: 0=Off, 1=Heat, 2=Cool, 3=Heat/Cool.
            // Protobuf omits the default zero. If Eco has already ended, retain
            // the reported current mode.
            requested =
              status.mode === 5
                ? ['off', 'heat', 'cool', 'heatcool'][status.targetTemperatureSetPointType ?? 0]
                : THERMOSTAT_STATUS_MODES[status.mode];
          }
        } else {
          requested = value.toLowerCase() === 'range' ? 'heatcool' : value.toLowerCase();
        }
        if (['heat', 'cool', 'heatcool', 'off', 'eco'].includes(requested) !== true || modes?.includes(requested) !== true) {
          break;
        }
        mode = requested;
        if (key === 'hvac_mode' && mode !== 'eco' && resource.value.thermostatStatus !== undefined) {
          let source = resource.device.id.thirdPartyId?.idType;
          if (typeof source !== 'string' || source.trim() === '') {
            break;
          }
          service = 'EnergyService';
          method = 'UpdateThermostatMode';
          request = {
            deviceId: resourceId,
            mode: mode === 'heatcool' ? 'THERMOSTAT_MODE_RANGE' : 'THERMOSTAT_MODE_' + mode.toUpperCase(),
            hvacActor: 'HVAC_ACTOR_IOS',
          };
        } else {
          thermostatTraits = [{ name: 'mode', value: { text: mode } }];
        }
        break;
      }
      case 'target_temperature':
      case 'target_temperature_low':
      case 'target_temperature_high': {
        if (resource?.metadata?.type !== DEVICE_TYPE.THERMOSTAT || typeof value !== 'number' || Number.isFinite(value) !== true) {
          break;
        }
        let range = attributes?.find((property) => property.name === 'thermostatTemperatureRange')?.value?.properties?.properties;
        let minimum = range?.find((property) => property.name === 'minThresholdCelsius')?.value?.number ?? THERMOSTAT_MIN_TEMPERATURE;
        let maximum = range?.find((property) => property.name === 'maxThresholdCelsius')?.value?.number ?? THERMOSTAT_MAX_TEMPERATURE;
        if (value < minimum || value > maximum || ['heat', 'cool', 'heatcool'].includes(mode) !== true) {
          break;
        }

        // Range writes send only requested properties, so a later write cannot resend
        // a stale companion threshold. Observed companions are used only for validation.
        if (mode === 'heatcool') {
          if (key === 'target_temperature') {
            break;
          }
          if (key === 'target_temperature_high' && Object.hasOwn(values, 'target_temperature_low') === true) {
            return { skip: true }; // The low-setting case sends the paired range once.
          }
          let hasLow = Object.hasOwn(values, 'target_temperature_low');
          let hasHigh = Object.hasOwn(values, 'target_temperature_high');
          let low = hasLow === true ? values.target_temperature_low : temperature?.thermostatTemperatureSetpointLowC?.number;
          let high = hasHigh === true ? values.target_temperature_high : temperature?.thermostatTemperatureSetpointHighC?.number;
          let buffer = attributes?.find((property) => property.name === 'bufferRangeCelsius')?.value?.number ?? 0;
          if (
            typeof low !== 'number' ||
            typeof high !== 'number' ||
            Number.isFinite(low) !== true ||
            Number.isFinite(high) !== true ||
            low < minimum ||
            high > maximum ||
            high - low < buffer
          ) {
            break;
          }

          // Write properties use unsuffixed names; Celsius read properties have a C suffix.
          thermostatTraits = [
            ...(hasLow === true ? [{ name: 'thermostatTemperatureSetpointLow', value: { number: low } }] : []),
            ...(hasHigh === true ? [{ name: 'thermostatTemperatureSetpointHigh', value: { number: high } }] : []),
          ];
        } else {
          if ((key === 'target_temperature_low' && mode !== 'heat') || (key === 'target_temperature_high' && mode !== 'cool')) {
            break;
          }

          let source = resource.device.id.thirdPartyId?.idType;
          if (typeof source !== 'string' || source.trim() === '') {
            break;
          }
          if (resource.value.thermostatStatus !== undefined && appliedMode === undefined) {
            service = 'EnergyService';
            // The Celsius command includes a mode. Reject it if a newer observation changed that mode before dispatch.
            beforeSend = () => THERMOSTAT_STATUS_MODES[this.resources.get(resourceId)?.value.thermostatStatus?.mode] === mode;
            method = 'UpdateTargetTemperature';
            request = {
              deviceId: resourceId,
              mode: mode === 'heat' ? 'THERMOSTAT_MODE_HEAT' : 'THERMOSTAT_MODE_COOL',
              temperature: { value },
              hvacActor: 'HVAC_ACTOR_IOS',
            };
          } else {
            // Trait-only devices and combined mode changes keep the mode-neutral write.
            thermostatTraits = [{ name: 'thermostatTemperatureSetpoint', value: { number: value } }];
          }
        }
        break;
      }
      case 'hot_water_boost_active': {
        let duration = value?.time === undefined ? 1800 : Number(value.time);
        if (
          resource?.metadata?.type !== DEVICE_TYPE.THERMOSTAT ||
          typeof value !== 'object' ||
          value === null ||
          Array.isArray(value) === true ||
          typeof value.state !== 'boolean' ||
          (value.state === true && HOTWATER_BOOST_TIMES.includes(duration) !== true)
        ) {
          break;
        }

        // Boost targets the associated thermostat; an explicit zero duration cancels it.
        service = 'EnergyService';
        method = 'UpdateHotWaterBoost';
        request = { deviceId: resourceId, duration: { seconds: value.state === true ? duration : 0 } };
        break;
      }
      case 'humidifier_enabled':
      case 'dehumidifier_enabled':
      case 'target_humidity_humidifier':
      case 'target_humidity_dehumidifier': {
        // Enable and target share one complete request; companions are consumed together.
        if (HUMIDITY_SETTINGS.find((name) => Object.hasOwn(values, name) === true) !== key) {
          return { skip: true };
        }
        let type = key.startsWith('target_') === true ? key.slice('target_humidity_'.length) : key.slice(0, -8);
        let enabledKey = type + '_enabled';
        let targetKey = 'target_humidity_' + type;
        let controlEnabled = values[enabledKey];
        let target = values[targetKey];
        if (
          resource?.metadata?.type !== DEVICE_TYPE.THERMOSTAT ||
          HUMIDITY_SETTINGS.some((name) => Object.hasOwn(values, name) === true && [enabledKey, targetKey].includes(name) !== true) ===
            true ||
          (controlEnabled !== undefined && typeof controlEnabled !== 'boolean') ||
          (target === undefined
            ? typeof controlEnabled !== 'boolean'
            : typeof target !== 'number' || Number.isFinite(target) !== true || target < 0 || target > 100)
        ) {
          throw new Error('Invalid or unsupported thermostat humidity setting');
        }
        let page = await this.#readPreferencePage(
          this.#connection,
          resource,
          GOOGLE_HOME_PREFERENCE_PAGE.THERMOSTAT_SETTINGS,
          targetCurrent,
        );
        if (targetCurrent() !== true) {
          throw new Error('Thermostat humidity settings are unavailable');
        }

        let settings = readThermostatPreferences(page, resourceId).humiditySettings;
        controlEnabled ??= settings?.enabled;
        target ??= settings?.target;
        if (
          settings?.type !== type ||
          typeof controlEnabled !== 'boolean' ||
          Number.isFinite(target) !== true ||
          target < (type === 'humidifier' ? 10 : 30) ||
          target > (type === 'humidifier' ? 60 : 80)
        ) {
          throw new Error('Incomplete or invalid thermostat humidity settings');
        }
        request = {
          hgsDeviceId: resourceId,
          humidityControlEnabled: controlEnabled,
          humidityControlValue: target,
          humidityType: type === 'humidifier' ? 'HUMIDITY_TYPE_HUMIDIFIER' : 'HUMIDITY_TYPE_DEHUMIDIFIER',
        };
        service = 'EnergyService';
        method = 'SetHumidity';
        break;
      }
      case 'fan_state': {
        // Foyer expresses manual fan operation as a duration; zero cancels it.
        // Duration and speed accompany fan_state rather than creating separate writes.
        let duration = values.fan_duration ?? 900;
        if (
          resource?.metadata?.type !== DEVICE_TYPE.THERMOSTAT ||
          typeof value !== 'boolean' ||
          typeof traits.fanSettings?.fanTimerEndTimestampSec?.number !== 'number' ||
          (value === true &&
            (typeof duration !== 'number' || Number.isInteger(duration) !== true || duration < 900 || duration > 604800)) ||
          (values.fan_timer_speed !== undefined && values.fan_timer_speed !== (value === true ? 1 : 0))
        ) {
          break;
        }
        service = 'EnergyService';
        method = 'UpdateThermostatFanMode';
        request = { deviceId: resourceId, duration: { seconds: value === true ? duration : 0 } };
        break;
      }
      case 'fan_duration':
      case 'fan_timer_speed':
        if (Object.hasOwn(values, 'fan_state') === true) {
          return { skip: true };
        }
        break;
      default:
        break;
    }
    if (thermostatTraits !== undefined) {
      // Mode and temperature properties share the thermostat's UpdateTraits routing.
      let source = resource?.device?.id?.thirdPartyId?.idType;
      if (typeof source === 'string' && source.trim() !== '') {
        // Generic write properties use the thermostat's unit, unlike the C-suffixed
        // read properties. Convert HomeKit Celsius without changing the device's unit.
        let fahrenheit = state['attributes.temperatureSetting.temperatureUnit']?.text === 'F';
        let changes = thermostatTraits.map((trait) =>
          fahrenheit === true && typeof trait.value.number === 'number'
            ? { ...trait, value: { number: adjustTemperature(trait.value.number, 'C', 'F', false) } }
            : trait,
        );
        request = {
          request: [
            {
              deviceId: { uuid: resourceId, internalId: { source } },
              categories: [{ name: 'temperatureSetting', traits: changes }],
            },
          ],
        };
      }
    }

    return { request, service, method, targetId, targetCurrent, beforeSend, mode };
  }

  // Protobuf cameras share a lightweight graph request; HomeGraph cameras reuse
  // committed discovery. This path never starts polling, push or trait enrichment.
  async getCameraIds(resourceId) {
    // AccountSession owns authentication and retry. An unavailable account cannot
    // start camera discovery or return IDs retained from an earlier login.
    let token = this.#token();
    if (token === undefined || typeof resourceId !== 'string' || resourceId.trim() === '') {
      return;
    }

    // The active HomeGraph source already downloaded and accepted this inventory.
    // Camera startup can reuse it without another graph request.
    if (this.#connection?.ready === true) {
      return { ...this.#connection.cameraIds?.get(resourceId) };
    }

    // Protobuf accounts need a separate, lightweight lookup. Its cache and client
    // belong to this login and endpoint; releasing it drops only its own pool reference.
    let fieldTest = this.#options.session?.account.fieldTest ?? this.#options.fieldTest;
    if (this.#cameraLookup !== undefined && (this.#cameraLookup.token !== token || this.#cameraLookup.fieldTest !== fieldTest)) {
      this.#cameraLookup.transport.release();
      this.#cameraLookup = undefined;
    }
    let read = this.#cameraLookup;
    // Use one ownership check for credentials, cache adoption and returned IDs.
    let isCurrent = () =>
      this.#cameraLookup === read &&
      this.#token() === token &&
      fieldTest === (this.#options.session?.account.fieldTest ?? this.#options.fieldTest);
    if (read === undefined) {
      // This object identifies the lookup owner. Late replies can still finish,
      // but must not populate a replacement owner's cache after refresh or shutdown.
      read = { token, fieldTest };
      this.#cameraLookup = read;
      read.transport = createFoyerTransport({
        uuid: this.#options.uuid,
        log: this.#options.log,
        fieldTest,
        // Recheck ownership for each request/retry so a retired client cannot reuse credentials.
        getAuthHeader: () => (isCurrent() === true ? 'Bearer ' + token : ''),
      });
    }

    // Reuse known IDs immediately. A fresh accepted graph also answers misses for
    // a short interval, so sequential camera retries do not each download it again.
    let cached = read.cameraIds?.get(resourceId);
    if (cached?.googleDeviceId !== undefined || cached?.legacyDeviceId !== undefined) {
      return { ...cached };
    }
    if (read.pending === undefined && read.refreshAfter > Date.now()) {
      return {};
    }

    // Every camera awaiting this account shares the same in-flight download.
    // The account owns the request, so stopping one camera does not cancel the others.
    read.pending ??= read.transport
      .command(
        GOOGLE_HOME_FOYER_PREFIX,
        'StructuresService',
        'GetHomeGraph',
        { requestId: crypto.randomUUID() },
        { retry: 2, timeout: HOMEGRAPH_TIMEOUT },
      )
      .then((response) => {
        if (response?.status !== 0 || response.data?.[0] === undefined) {
          throw new Error('Camera identity discovery failed');
        }
        if (isCurrent() === true) {
          read.cameraIds = indexCameraIds(response.data[0]);
        }
      })
      .catch(() => {
        // Lookup failures pass through the ordinary GET logger; never forward request details or credentials.
        throw new Error('Camera identity discovery failed');
      })
      .finally(() => {
        // Keep known IDs through failed refreshes, and rate-limit further misses.
        // An initial failure has no index, so callers can retry the failed discovery.
        read.pending = undefined;
        if (isCurrent() === true && read.cameraIds !== undefined) {
          read.refreshAfter = Date.now() + CAMERA_LOOKUP_REFRESH_INTERVAL;
        }
      });
    await read.pending;

    // Authentication or endpoint selection may change while the request completes.
    // Return undefined for a retired lookup so Streamer cannot open it.
    return isCurrent() === true ? { ...read.cameraIds?.get(resourceId) } : undefined;
  }

  // A graph GET may start discovery. Device queries use this account's discovered
  // resources; location_weather uses the shared virtual weather field names.
  async get(resourceId = undefined, key = undefined) {
    if (resourceId === undefined) {
      if ((await this.connect()) !== true) {
        return;
      }
      return { source: DATA_SOURCE.HOMEGRAPH, value: structuredClone(this.#connection.graph) };
    }
    if (key === 'camera_ids' && this.#connection?.pending !== undefined) {
      await this.#connection.pending;
    }
    if (key === 'location_weather') {
      let connection = this.#connection;
      let token = this.#token();
      let home = this.homes.get(resourceId);
      let weather = await this.#getWeather(resourceId);
      if (weather !== undefined) {
        // Keep later home updates from replaying the initial weather reading.
        let accepted = await this.#commit(
          connection,
          () => {
            let homes = new Map(this.homes);
            homes.set(resourceId, { ...home, weather });
            let graph = {
              ...connection.graph,
              homes: connection.graph.homes.map((item) => (item.uuid === resourceId ? { ...item, weather } : item)),
            };
            return { homes, resources: this.resources, graph };
          },
          () => this.#connection === connection && this.homes.get(resourceId) === home && this.#token() === token,
        );
        return accepted === true ? weather : undefined;
      }
      return;
    }
    let id = resourceId;
    let resource = this.resources.get(id);
    if (resource === undefined || this.#connection === undefined || this.#token() === undefined) {
      throw new Error('HomeGraph device GET requires a discovered device');
    }
    let result = Object.hasOwn(resource?.value ?? {}, key) === true ? structuredClone(resource.value[key]) : undefined;

    // Camera queries require a committed Nest resource and this account's live transport.
    let cameraAvailable =
      typeof resource?.value === 'object' &&
      resource.value !== null &&
      resource.value.googleHome?.id?.thirdPartyId?.idType?.startsWith('nest') === true &&
      this.#connection.transport !== undefined;
    if (
      key === 'camera_ids' &&
      cameraAvailable === true &&
      ['action.devices.types.CAMERA', 'action.devices.types.DOORBELL'].includes(resource.value.googleHome.type) === true
    ) {
      let connection = this.#connection;
      let token = this.#token();
      let value = await this.getCameraIds(id);
      return this.#connection === connection && this.#token() === token && this.#isDeviceCurrent(id, resource) === true ? value : undefined;
    }

    if (key === 'camera_snapshot') {
      let type = resource?.value?.googleHome?.type;
      if (cameraAvailable === true && ['action.devices.types.CAMERA', 'action.devices.types.DOORBELL'].includes(type) === true) {
        // The query owns its deadline and cancellation.
        let connection = this.#connection;
        let controller = new AbortController();
        let timer = undefined;
        (connection.snapshots ??= new Set()).add(controller);

        try {
          result = await Promise.race([
            this.#getCameraSnapshot(id, controller.signal),
            new Promise((_, reject) => {
              controller.signal.addEventListener('abort', () => reject(new Error('HomeGraph camera snapshot request failed')), {
                once: true,
              });
              timer = setTimeout(() => controller.abort(), SNAPSHOT_TIMEOUT);
            }),
          ]);
        } finally {
          clearTimeout(timer);
          controller.abort();
          connection.snapshots.delete(controller);
        }
      }
    } else if (key === 'camera_events') {
      result = [];
      if (
        cameraAvailable === true &&
        this.#connection.ready === true &&
        this.homes.has(resource.structureId) === true &&
        [DEVICE_TYPE.CAMERA, DEVICE_TYPE.DOORBELL].includes(resource.metadata.type) === true
      ) {
        result = await this.#getCameraEvents(id);
      }
    }

    return result;
  }

  // Weather belongs to a discovered home, or a home in the current discovery read.
  // Return only verified virtual weather fields; missing measurements stay unknown.
  async #getWeather(structureId, home = this.homes.get(structureId)) {
    let connection = this.#connection;
    let previous = this.homes.get(structureId);
    let previousCoordinates = structuredClone(previous?.address?.coordinates);
    let coordinates = home?.address?.coordinates;
    if (
      connection?.transport === undefined ||
      Number.isFinite(coordinates?.latitude) !== true ||
      Math.abs(coordinates.latitude) > 90 ||
      Number.isFinite(coordinates?.longitude) !== true ||
      Math.abs(coordinates.longitude) > 180
    ) {
      return;
    }
    let { latitude, longitude } = coordinates;
    let response = await this.#request(
      connection,
      'StructuresService',
      'GetOutdoorWeatherInfo',
      {
        structureId,
        latitude,
        longitude,
      },
      () => {
        // A moved or removed home must not receive weather for its previous location.
        return (
          this.homes.get(structureId) === previous &&
          isDeepStrictEqual(this.homes.get(structureId)?.address?.coordinates, previousCoordinates) === true
        );
      },
    );
    // A present FloatValue wrapper with an omitted scalar represents 0 °C.
    let temperature = response?.weather?.temperatureC;
    let value = temperature?.value ?? (temperature?.constructor === Object ? 0 : undefined);
    if (Number.isFinite(value) === true) {
      return {
        current_temperature: value,
        condition: typeof response.weather.description === 'string' ? response.weather.description : undefined,
      };
    }
  }

  // Resolve and download this camera's current image. GET owns cancellation;
  // discovery/push processing continues to own the source cache.
  async #getCameraSnapshot(id, signal) {
    let connection = this.#connection;

    try {
      let device = structuredClone(this.resources.get(id).value.googleHome);
      let token = this.#token();
      let isCurrent = () => {
        let current = this.resources.get(id)?.value.googleHome;
        return (
          this.#connection === connection &&
          signal.aborted === false &&
          this.#token() === token &&
          isDeepStrictEqual(current?.id, device.id) === true &&
          isDeepStrictEqual(current?.otherIds, device.otherIds) === true
        );
      };
      let traits = this.resources.get(id).value.traits;
      let before = traits
        .find((category) => category.name === 'cameraStream')
        ?.traits?.find((trait) => trait.name === 'cameraStreamLiveViewImage')?.value;
      let oldTimestamp = before?.properties?.properties?.find((property) => property.name === 'timestampSeconds')?.value?.number;
      let { promise, resolve } = Promise.withResolvers();
      let accepted = undefined;
      let waiter = (updated) => {
        let image = updated
          ?.find((category) => category.name === 'cameraStream')
          ?.traits?.find((trait) => trait.name === 'cameraStreamLiveViewImage')?.value;
        let properties = image?.properties?.properties ?? [];
        let url = properties.find((property) => property.name === 'imageUrl')?.value?.text;
        let timestamp = properties.find((property) => property.name === 'timestampSeconds')?.value?.number;
        if (
          typeof url === 'string' &&
          url !== '' &&
          (Number.isFinite(timestamp) === true && Number.isFinite(oldTimestamp) === true
            ? timestamp > oldTimestamp
            : isDeepStrictEqual(image, before) !== true)
        ) {
          accepted = updated;
          resolve();
        }
      };
      let cancelWait = () => resolve();
      let waitTimer = undefined;
      (connection.snapshotWaiters ??= new Map()).set(waiter, id);
      signal.addEventListener('abort', cancelWait, { once: true });
      try {
        // Reading an image URL does not take a picture. Ask the camera to capture
        // one, with the waiter installed first because push can precede the reply.
        let response = await this.#request(
          connection,
          'HomeControlService',
          'UpdateTraits',
          {
            request: [
              {
                deviceId: { uuid: id, internalId: { source: device.id.thirdPartyId.idType } },
                categories: [{ name: 'cameraStream', traits: [{ name: 'cameraStreamLiveViewImage', value: { boolean: true } }] }],
              },
            ],
          },
          () => isCurrent() === true && (connection.snapshotRetry?.get(id) ?? 0) <= Date.now(),
          { timeout: 2000, retry: 1 },
        );
        if (response !== undefined && isCurrent() === true) {
          waiter(this.resources.get(id)?.traits);
          waitTimer = setTimeout(resolve, 2000);
          await promise;
          if (accepted === undefined && isCurrent() === true) {
            // Polling fallback: read this camera only, leaving discovery and the
            // committed source cache under their existing ingestion lifecycle.
            let refreshed = await this.#request(
              connection,
              'HomeControlService',
              'GetTraits',
              {
                deviceIds: [{ uuid: id }],
                reason: 'REASON_FETCH_CAMERA_STREAM_TRAIT',
              },
              isCurrent,
              { timeout: 1000, retry: 1 },
            );
            waiter(refreshed?.device?.find((entry) => entry.uuid?.value === id)?.category);
          }
        }
      } catch (error) {
        // A failed capture can still use the camera's existing image reference.
        if (error.status === GrpcTransport.STATUS.RESOURCE_EXHAUSTED && isCurrent() === true) {
          (connection.snapshotRetry ??= new Map()).set(id, Date.now() + SNAPSHOT_RETRY_INTERVAL);
          this.#options.log?.debug?.('HomeGraph camera snapshot resource limit reached. Reusing the available image for 60 seconds.');
        }
      } finally {
        clearTimeout(waitTimer);
        signal.removeEventListener('abort', cancelWait);
        connection.snapshotWaiters.delete(waiter);
      }
      if (isCurrent() !== true) {
        return;
      }
      traits = accepted ?? this.resources.get(id).traits;
      let images = traits.find((category) => category.name === 'cameraStream')?.traits;
      // Migrated cameras may publish only the placeholder image reference.
      // Prefer a live capture; use the supplied fallback without constructing a URL.
      let imageUrl = undefined;
      for (let name of ['cameraStreamLiveViewImage', 'cameraStreamPlaceholderImage']) {
        let properties = images?.find((trait) => trait.name === name)?.value?.properties?.properties;
        imageUrl = properties?.find((property) => property.name === 'imageUrl')?.value?.text;
        if (typeof imageUrl === 'string' && imageUrl !== '') {
          break;
        }
      }
      if (typeof imageUrl !== 'string' || imageUrl === '') {
        return;
      }
      let url = new URL(imageUrl);
      let legacy = /^nexusapi-[a-z0-9-]+\.camera\.home\.(?:ft\.)?nest\.com$/.test(url.hostname) === true;
      let media = url.hostname === 'nest-camera-media.googleapis.com';
      let path =
        legacy === true
          ? /^\/resources\/([^/]+)\/live_image$/.exec(url.pathname)
          : /^\/download\/thumbnails\/(?:[A-Za-z0-9_-]+\/)+devices\/([^/]+)(?:\/id\/[^/]+)?$/.exec(url.pathname);
      let aliases = [
        device.id.googleUuid,
        ...(device.otherIds?.otherThirdPartyId ?? []).filter((alias) => alias.idType === 'PHX').map((alias) => alias.id),
      ];

      // Never forward credentials to arbitrary hosts, redirected URLs or another
      // camera's resource path. HomeGraph's PHX alias binds these URLs to the device.
      if (
        url.protocol !== 'https:' ||
        url.username !== '' ||
        url.password !== '' ||
        url.port !== '' ||
        url.hash !== '' ||
        (legacy !== true && media !== true) ||
        path === null ||
        aliases.includes(path[1]) !== true
      ) {
        throw new Error('Untrusted snapshot image reference');
      }

      let credential = legacy === true ? await this.#getOliveToken(connection, token) : undefined;
      if (isCurrent() !== true || (legacy === true && credential === undefined)) {
        return;
      }
      let response = await fetchWrapper(fetchWrapper.GET, url.href, {
        headers: {
          Authorization: legacy === true ? 'Basic ' + credential : 'Bearer ' + token,
          Referer: GOOGLE_HOME_REFERER + '/',
          Origin: GOOGLE_HOME_REFERER,
          'User-Agent': GOOGLE_HOME_USER_AGENT,
        },
        redirect: 'error',
        retry: 1,
        timeout: SNAPSHOT_TIMEOUT,
        maxResponseBytes: SNAPSHOT_MAX_BYTES,
        signal,
      });
      if (Number(response.headers.get('content-length')) > SNAPSHOT_MAX_BYTES) {
        await response.body?.cancel();
        throw new Error('Snapshot exceeds image size limit');
      }

      // fetchWrapper bounds actual streamed bytes, including replies without Content-Length.
      let buffer = Buffer.from(await response.arrayBuffer());

      // HomeKit expects JPEG snapshots; reject empty bodies and HTML/error responses.
      return isCurrent() === true && buffer.length >= 3 && buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255 ? buffer : undefined;
    } catch {
      // HTTP errors can contain signed URLs or credentials; keep the public error fixed.
      throw new Error('HomeGraph camera snapshot request failed');
    }
  }

  // Share the pending request and its result across snapshots and streams. Only
  // invalidate the credential the server rejected, even if another camera renewed it.
  #getOliveToken(connection, token) {
    let cached = connection.oliveToken;
    if (cached?.oauth === token && cached.expires > Date.now()) {
      return cached.promise;
    }

    let entry = { oauth: token, expires: Infinity };
    connection.oliveToken = entry;
    let current = () => connection.oliveToken === entry && this.#connection === connection && this.#token() === token;
    entry.promise = this.#request(connection, 'ClientOliveTokenService', 'GetOliveToken', {}, current)
      .then((result) => {
        if (current() !== true) {
          entry.expires = 0;
          return;
        }
        let duration = Number(result?.response?.validity?.seconds);
        let olive = result?.response?.token;
        if (typeof olive !== 'string' || olive.trim() === '' || Number.isFinite(duration) !== true || duration <= 0) {
          throw new Error('Camera credential unavailable');
        }
        entry.expires = Date.now() + Math.min(duration, 3600) * 1000 - 10000;
        return olive;
      })
      .catch((error) => {
        entry.expires = 0;
        throw error;
      });
    return entry.promise;
  }

  // Share in-flight timeline reads only, matching protobuf camera history reads.
  // Each later poll fetches fresh history after the previous request settles.
  async #getCameraEvents(id) {
    let connection = this.#connection;
    let resource = this.resources.get(id);
    let home = resource.structureId;
    let identity = structuredClone(resource.value.googleHome?.id);
    let token = this.#token();
    let isCurrent = () =>
      this.#connection === connection &&
      this.#token() === token &&
      this.resources.get(id)?.structureId === home &&
      isDeepStrictEqual(this.resources.get(id)?.value.googleHome?.id, identity) === true;
    let caches = (connection.cameraEvents ??= new Map());
    let read = caches.get(id);
    let now = Date.now();
    if (read === undefined || read.token !== token || read.home !== home || isDeepStrictEqual(read.identity, identity) !== true) {
      if (read !== undefined) {
        read.retired = true;
      }
      read = { token, home, identity, retired: false };
      let pending = read;
      caches.set(id, pending);
      pending.promise = this.#request(
        connection,
        'CameraService',
        'ListTimelinePeriods',
        {
          request: {
            deviceId: id,
            startTime: { seconds: Math.floor(now / 1000) - 60 },
            endTime: { seconds: Math.floor(now / 1000) },
          },
          field2: 1,
          strongRead: true,
        },
        () => isCurrent() === true && caches.get(id) === pending,
        { timeout: 4000, retry: 1 },
      ).finally(() => {
        // Success and failure both release this slot. Old completions must not
        // clear a replacement read, and retirement remains visible to waiters.
        if (caches.get(id) === pending) {
          caches.delete(id);
        }
      });
    }
    let response = undefined;
    try {
      response = await read.promise;
    } catch (error) {
      // Match protobuf's expected history-timeout handling without hiding other failures.
      if (error.status === 4) {
        return [];
      }
      throw error;
    }
    if (response === undefined || isCurrent() !== true || read.retired === true) {
      return [];
    }
    let events = new Map();
    now = Date.now();
    for (let period of (response.periods ?? []).slice(0, CAMERA_HISTORY_LIMIT)) {
      let session = period.recorded?.session ?? period.noVideo?.session ?? period.unknown?.session;
      for (let track of (session?.tracks ?? []).slice(0, CAMERA_HISTORY_LIMIT)) {
        let start = cameraMilliseconds(track.startTime);
        let end = track.endTime === undefined ? start : cameraMilliseconds(track.endTime);
        if (
          typeof track.trackId !== 'string' ||
          track.trackId === '' ||
          track.trackId.length > 512 ||
          Number.isFinite(start) !== true ||
          Number.isFinite(end) !== true ||
          start <= 0 ||
          end < start ||
          end < now - CAMERA_EVENT_WINDOW ||
          end > now + CAMERA_EVENT_WINDOW
        ) {
          continue;
        }

        // Keep the event vocabulary and millisecond timestamps used by protobuf
        // cameras. Session media padding must not become the detection timestamp.
        let types = [
          ...new Set(
            (track.eventTypes ?? [])
              .map((type) => {
                let aliases = {
                  EVENT_TYPE_FACE_FAMILIAR: 'face',
                  EVENT_TYPE_FACE_UNFAMILIAR: 'unfamiliar-face',
                  EVENT_TYPE_MOVING_VEHICLE: 'vehicle',
                  EVENT_TYPE_ANIMAL_OTHER: 'animal',
                };
                return (
                  aliases[type] ??
                  (typeof type === 'string' && type.startsWith('EVENT_TYPE_') === true
                    ? type.slice(11).toLowerCase().replaceAll('_', '-')
                    : undefined)
                );
              })
              .filter((type) => type !== undefined && type !== 'unspecified'),
          ),
        ];
        // A track ID can be reused for separate presses. Revisions keep the same start.
        let episode = JSON.stringify([track.trackId, types.includes('doorbell') === true ? start : null]);
        if (types.length > 0 && (events.get(episode)?.end_time ?? -1) <= end) {
          events.set(episode, {
            id: track.trackId,
            playback_time: start,
            start_time: start,
            end_time: end,
            types,
            zone_ids: (track.activityZones ?? [])
              .map((zone) => zone.zoneId)
              .filter((zone) => typeof zone === 'string' && zone.length > 0 && zone.length <= 128),
          });
        }
      }
    }
    return [...events.values()].sort((a, b) => b.start_time - a.start_time);
  }

  // Push merges partial categories; full reads replace absent fields. Structured
  // values remain atomic, and older image timestamps never overwrite newer ones.
  #mergeTraits(previous, updates, replace = false) {
    if (Array.isArray(updates) !== true || updates.length > 128) {
      throw new Error('Invalid HomeGraph push categories');
    }

    // Untouched categories are immutable here. Copy only updated categories and
    // incoming trait values so rejected commits cannot mutate the accepted cache.
    let prior = new Map(previous.map((category) => [category.name, category]));
    let categories = replace === true ? new Map() : prior;
    for (let category of updates) {
      if (
        typeof category?.name !== 'string' ||
        category.name.length === 0 ||
        category.name.length > 128 ||
        Array.isArray(category.traits ?? []) !== true ||
        (category.traits?.length ?? 0) > 1024
      ) {
        throw new Error('Invalid HomeGraph push category');
      }
      let existing = categories.get(category.name);
      let traits = new Map((existing?.traits ?? []).map((trait) => [trait.name, trait]));
      let { traits: incomingTraits, ...details } = category;
      for (let trait of incomingTraits ?? []) {
        if (typeof trait?.name !== 'string' || trait.name.length === 0 || trait.name.length > 128 || trait.value === undefined) {
          throw new Error('Invalid HomeGraph push trait');
        }

        // Camera references can be replayed at registration. An older capture must
        // not replace a newer URL already obtained through GetTraits or push.
        if (category.name === 'cameraStream' && trait.name === 'cameraStreamLiveViewImage') {
          let old = traits.get(trait.name) ?? prior.get(category.name)?.traits?.find((entry) => entry.name === trait.name);
          let before = old?.value?.properties?.properties?.find((item) => item.name === 'timestampSeconds')?.value?.number;
          let after = trait.value?.properties?.properties?.find((item) => item.name === 'timestampSeconds')?.value?.number;
          if (Number.isFinite(before) === true && Number.isFinite(after) === true && after < before) {
            traits.set(trait.name, old);
            continue;
          }
        }
        traits.set(trait.name, structuredClone(trait));
      }
      if (traits.size > 1024) {
        throw new Error('HomeGraph push trait limit exceeded');
      }
      categories.set(category.name, { ...existing, ...structuredClone(details), traits: [...traits.values()] });
    }
    if (categories.size > 128) {
      throw new Error('HomeGraph push category limit exceeded');
    }
    return [...categories.values()];
  }

  // Publish each named Foyer trait as an ordinary top-level bucket, just as Observe
  // publishes trait labels. System's existing shallow merge then preserves siblings.
  // The API cache retains source-native snapshots. Normalise the verified overlap
  // between typed thermostat status and traits here, so HomeKit and commands use
  // the same state without teaching System about either transport representation.
  #notificationValue(value) {
    let { traits, ...result } = value;
    for (let category of traits ?? []) {
      for (let trait of category.traits ?? []) {
        // Push can supply this default while GetTraits omits it. Compare both
        // representations as absent; real online values and detail reasons remain
        // observable, including a meaningful reason being cleared back to default.
        if (category.name === 'deviceStatus' && trait.name === 'onlineStateDetails' && trait.value?.text === 'stateUnspecified') {
          continue;
        }
        result[category.name + '.' + trait.name] = trait.value;
      }
      for (let property of category.attributes?.properties ?? []) {
        result['attributes.' + category.name + '.' + property.name] = property.value;
      }
    }
    let status = value.thermostatStatus;
    if (status !== undefined) {
      let mode = THERMOSTAT_STATUS_MODES[status.mode];
      result['temperatureSetting.mode'] = mode === undefined ? undefined : { text: mode };
      // These are status snapshots, not sparse trait deltas. Clear omitted targets
      // (notably when Off) instead of reviving old setpoints from GetTraits.
      // Eco uses its own stored range; -9999 is the observed disabled sentinel.
      let setpoints = mode === 'eco' ? status.ecoSetpoints : status;
      for (let [field, property] of [
        ['heatSetpointC', 'thermostatTemperatureSetpointLowC'],
        ['coolSetpointC', 'thermostatTemperatureSetpointHighC'],
        ['ambientTemperatureC', 'ambientAirTemperatureC'],
      ]) {
        let wrapper = field === 'ambientTemperatureC' ? status[field] : setpoints?.[field];
        let number = wrapper !== null && typeof wrapper === 'object' ? (wrapper.value ?? 0) : undefined;
        result['temperatureSetting.' + property] =
          typeof number === 'number' && Number.isFinite(number) === true && number !== -9999 ? { number } : undefined;
      }
      result['temperatureSetting.thermostatTemperatureSetpointC'] =
        mode === 'heat'
          ? result['temperatureSetting.thermostatTemperatureSetpointLowC']
          : mode === 'cool'
            ? result['temperatureSetting.thermostatTemperatureSetpointHighC']
            : undefined;
      let humidity =
        status.ambientHumidityPercent !== null && typeof status.ambientHumidityPercent === 'object'
          ? (status.ambientHumidityPercent.value ?? 0)
          : undefined;
      // Typed humidity is a percentage; GetTraits and the existing field map use
      // a fraction. An absent wrapper stays unknown, while an empty wrapper is 0.
      result['temperatureSetting.ambientAirHumidity'] =
        typeof humidity === 'number' && humidity >= 0 && humidity <= 100 ? { number: humidity / 100 } : undefined;
      result['temperatureSetting.activeThermostatMode'] =
        mode === undefined ? undefined : { text: status.heating === true ? 'heat' : status.cooling === true ? 'cool' : 'none' };
      if ([1, 2].includes(status.temperatureScale) === true) {
        result['attributes.temperatureSetting.temperatureUnit'] = { text: status.temperatureScale === 2 ? 'F' : 'C' };
      }
      let modes = status.availableModes?.map((code) => THERMOSTAT_STATUS_MODES[code]).filter((name) => name !== undefined);
      if (modes?.length > 0) {
        result['attributes.temperatureSetting.availableThermostatModes'] = { array: { values: modes.map((text) => ({ text })) } };
      }
    }
    return result;
  }

  // Gather identity and initial preference/status baselines before discovery commits.
  // Identity failures retain per-device backoff; optional state failures keep the
  // previous value unless the device explicitly rejects the page.
  async #refreshDeviceInformation(connection, resources, refreshStatus) {
    let token = this.#token();
    let isCurrent = () => this.#connection === connection && this.#token() === token;

    // Share one iterator per phase: each async loop takes the next device only
    // after its previous read finishes. Four reads share the account connection;
    // retired sessions stop taking work and all in-flight reads settle before returning.
    let readDevices = async (read) => {
      let pending = resources.values();
      let results = await Promise.all(
        Array.from({ length: Math.min(DEVICE_READ_CONCURRENCY, resources.size) }, async () => {
          for (let resource of pending) {
            if (isCurrent() !== true || (await read(resource)) === false) {
              return false;
            }
          }
          return true;
        }),
      );
      return results.every((result) => result === true) && isCurrent();
    };
    let readIdentity = async (resource) => {
      let model = resource.device.hardware?.model;
      if (
        ((resource.metadata.type === DEVICE_TYPE.TEMPSENSOR && model === 'Nest Temperature Sensor') ||
          (resource.metadata.type === DEVICE_TYPE.THERMOSTAT && typeof model === 'string') ||
          (resource.metadata.type === DEVICE_TYPE.PROTECT && model === 'Nest Protect') ||
          (resource.metadata.type === DEVICE_TYPE.LOCK && typeof model === 'string') ||
          [DEVICE_TYPE.CAMERA, DEVICE_TYPE.DOORBELL, DEVICE_TYPE.HEATLINK].includes(resource.metadata.type) === true) !== true ||
        resource.value.technicalInformation !== undefined ||
        typeof resource.structureId !== 'string' ||
        (connection.technicalRetry?.get(resource.id) ?? 0) > Date.now()
      ) {
        return;
      }
      let pageCode = GOOGLE_HOME_PREFERENCE_PAGE.DEVICE_INFORMATION;
      if (resource.metadata.type === DEVICE_TYPE.THERMOSTAT) {
        pageCode = GOOGLE_HOME_PREFERENCE_PAGE.THERMOSTAT_SETTINGS;
      } else if (resource.metadata.type === DEVICE_TYPE.TEMPSENSOR) {
        pageCode = GOOGLE_HOME_PREFERENCE_PAGE.TEMPERATURE_SENSOR_SETTINGS;
      } else if (resource.metadata.type === DEVICE_TYPE.LOCK) {
        pageCode = GOOGLE_HOME_PREFERENCE_PAGE.LOCK_DEVICE_INFORMATION;
      }
      try {
        let page = await this.#readPreferencePage(connection, resource, pageCode, isCurrent);
        if (page === undefined || isCurrent() !== true) {
          return;
        }

        // Passing a thermostat ID enables Heat Link association; other device
        // pages must not acquire a paired identity merely from similar subtitles.
        let thermostatId = resource.metadata.type === DEVICE_TYPE.THERMOSTAT ? resource.id : undefined;
        let details = {
          ...readIdentityPreferences(page, thermostatId),
          ...(thermostatId === undefined ? {} : readThermostatPreferences(page, thermostatId)),
        };
        if (resource.metadata.type !== DEVICE_TYPE.CAMERA) {
          delete details.floodlightId;
        }
        if (details.technicalInformation !== undefined) {
          resource.value = { ...resource.value, ...details };
          connection.technicalRetry?.delete(resource.id);
          return;
        }
      } catch (error) {
        if (isCurrent() === true) {
          this.#options.log?.debug?.(
            'HomeGraph technical information unavailable for %s (page %s, gRPC status %s); retrying later',
            resource.metadata.type,
            pageCode,
            Number.isInteger(error?.status) === true ? error.status : 'unknown',
          );
        }
      }
      if (isCurrent() === true) {
        (connection.technicalRetry ??= new Map()).set(resource.id, Date.now() + PREFERENCE_RETRY_INTERVAL);
      }
    };

    // Pages on one device are read sequentially within the shared worker limit.
    // Absent means unread, null stops polling, Infinity also blocks pushes.
    let readPreferences = async (resource) => {
      if (this.#options.discoveryOnly === true || typeof resource.structureId !== 'string') {
        return;
      }
      for (let rule of DEVICE_PREFERENCES) {
        if (
          rule.devices.includes(resource.metadata.type) === false ||
          (rule.requiresIdentity === true && resource.value.technicalInformation === undefined)
        ) {
          continue;
        }
        let { page, property } = rule;
        let schedule = (resource.preferenceSchedule ??= {});
        if (schedule[page] === null || schedule[page] > Date.now()) {
          continue;
        }
        let result = await this.#readDevicePreference(connection, resource, rule, isCurrent);
        if (result === undefined) {
          return false;
        }
        schedule[page] = result.nextRead;
        resource.value[property] = result.settings;
      }
    };

    // Wired Heat Links may be identified only by the plugin's serial override.
    // Read status for identified thermostats without guessing their accessories.
    let readThermostatBaseline = async (resource) => {
      if (
        resource.metadata.type !== DEVICE_TYPE.THERMOSTAT ||
        resource.value.technicalInformation === undefined ||
        (refreshStatus !== true &&
          this.#isDeviceCurrent(resource.id, resource) === true &&
          this.resources.get(resource.id).value.technicalInformation !== undefined)
      ) {
        return;
      }
      try {
        let response = await this.#request(connection, 'EnergyService', 'GetThermostatStatus', { deviceId: resource.id });
        if (response === undefined) {
          return false;
        }
        let status = readThermostatStatus(response.thermostatStatus, resource.id);
        if (status === undefined) {
          throw new Error('Unexpected thermostat status');
        }
        resource.value.thermostatStatus = status;
      } catch {
        this.#options.log?.debug?.('HomeGraph thermostat status unavailable; existing state retained');
        return;
      }

      // Discovery and runtime collect the same temperature selections.
      // Ordinary polling reuses the accepted values.
      if (resource.value.thermostatStatus.hotWater === undefined) {
        delete resource.value.hotWaterPreferences;
        return;
      }
      if (typeof resource.structureId !== 'string' || resource.structureId === '') {
        return;
      }
      try {
        let pageCode = GOOGLE_HOME_PREFERENCE_PAGE.THERMOSTAT_HOT_WATER_SETTINGS;
        let page = await this.#readPreferencePage(connection, resource, pageCode, isCurrent);
        if (page === undefined || isCurrent() !== true) {
          return false;
        }
        let preferences = readHotWaterPreferences(page, resource.id);
        if (preferences !== undefined) {
          resource.value.hotWaterPreferences = preferences;
        }
      } catch {
        // A failed optional read keeps the last accepted scale for this thermostat.
      }
    };

    // Finish each phase's worker pool before advancing. In particular, the typed
    // thermostat baseline depends on identity accepted by the first phase.
    for (let read of [readIdentity, readPreferences, readThermostatBaseline]) {
      if ((await readDevices(read)) !== true) {
        return false;
      }
    }
    return isCurrent();
  }
}

// Each caller owns its client; the account UUID pools the underlying HTTP/2 session.
function createFoyerTransport(options) {
  // Discovery and camera signalling use the same schema and Google Home client profile.
  let protoPath = path.join(__dirname, 'protobuf/googlehome/foyer.proto');
  let environmentType = getProtoType(protoPath, GOOGLE_HOME_FOYER_PREFIX + 'ClientEnvironment');

  // Construction is lazy: GrpcTransport opens/attaches the HTTP/2 session on request.
  // Separate clients share that session and release their references independently.
  return new GrpcTransport({
    log: options.log,
    protoPath,
    foyerEnvironment: Buffer.from(environmentType.encode(GOOGLE_HOME_CLIENT_ENVIRONMENT).finish()).toString('base64'),
    endpointHost: options.fieldTest === true ? GOOGLE_HOME_FOYER_ENDPOINTS.FIELD_TEST : GOOGLE_HOME_FOYER_ENDPOINTS.PRODUCTION,
    // This is the account UUID, not the camera ID; the endpoint completes the pool key.
    uuid: options.uuid,
    userAgent: GOOGLE_HOME_USER_AGENT,
    referer: GOOGLE_HOME_REFERER,
    origin: GOOGLE_HOME_REFERER,
    requestTimeout: 15000,
    bufferInitial: 8 * 1024,
    bufferMax: 10 * 1024 * 1024,
    // Resolve credentials when sending, including retries, rather than freezing them here.
    getAuthHeader: options.getAuthHeader,
  });
}

// Timeline timestamps require seconds and a valid fractional part.
function cameraMilliseconds(value) {
  let nanos = value?.nanos ?? 0;
  if (Number.isInteger(nanos) === false || nanos < 0 || nanos >= 1e9) {
    return NaN;
  }
  return Number(value?.seconds) * 1000 + nanos / 1e6;
}

// Index one account's accepted inventory once; camera startup only reads this map.
function indexCameraIds(graph) {
  let index = new Map();
  // Foyer can place cameras under a home, inside its rooms, or in the unassigned
  // list. Discovery and streaming must recognise the same topology.
  let groups = Object.values(graph?.homes ?? {}).flatMap((home) => [
    home?.devices,
    ...Object.values(home?.rooms ?? {}).map((room) => room?.devices),
  ]);
  groups.push(graph?.unassignedDevices);
  for (let devices of groups) {
    for (let device of Object.values(devices ?? {})) {
      let provider = device?.id?.thirdPartyId?.idType;
      let keys = new Set([device?.id?.googleUuid]);
      let streamingDeviceId = undefined;
      let legacyDeviceId = undefined;

      // Collect routable aliases and transport IDs together. Provider namespaces
      // prevent another integration's matching ID text from routing a Nest camera.
      for (let alias of [device?.id?.thirdPartyId, ...Object.values(device?.otherIds?.otherThirdPartyId ?? {})]) {
        let { id, idType } = alias ?? {};
        if (
          typeof id !== 'string' ||
          (idType !== undefined &&
            (typeof idType !== 'string' || (idType.startsWith('nest') !== true && ['PHX', 'CAMERA'].includes(idType) !== true)))
        ) {
          continue;
        }
        keys.add(id);

        // Keep the PHX prefix for JoinStream.
        if (idType === 'PHX' && id.startsWith('DEVICE_') === true && id.length > 7) {
          streamingDeviceId ??= id;
        }
        if (idType === 'CAMERA' && id.startsWith('quartz.') === true && id.length > 7) {
          legacyDeviceId ??= id.slice(7);
        }
      }

      // Older partial records can omit the provider, but must establish Nest
      // ownership through a typed PHX or Quartz alias. Explicit foreign providers fail closed.
      if (
        (device?.type !== undefined && ['action.devices.types.CAMERA', 'action.devices.types.DOORBELL'].includes(device.type) !== true) ||
        (provider === undefined
          ? streamingDeviceId === undefined && legacyDeviceId === undefined
          : typeof provider !== 'string' || (provider.startsWith('nest') !== true && ['PHX', 'CAMERA'].includes(provider) !== true))
      ) {
        continue;
      }

      // Some Google Home records supply PHX only as the primary third-party ID.
      let primaryId = device?.id?.thirdPartyId?.id;
      if (typeof primaryId === 'string' && primaryId.startsWith('DEVICE_') === true && primaryId.length > 7) {
        streamingDeviceId ??= primaryId;
      }
      for (let key of keys) {
        if (typeof key !== 'string' || key.trim() === '') {
          continue;
        }

        // Untyped legacy PHX aliases supply JoinStream's ID only when looked up
        // by that alias; they do not establish it for the Google UUID.
        let ids = {
          streamingDeviceId: streamingDeviceId ?? (key.startsWith('DEVICE_') === true && key.length > 7 ? key : undefined),
          googleDeviceId: device?.id?.googleUuid,
          legacyDeviceId,
        };
        // Null permanently marks an ambiguous alias for this inventory. Later
        // duplicates must not restore it, while independent aliases remain usable.
        let previous = index.get(key);
        if (previous === null) {
          continue;
        }
        if (previous !== undefined) {
          for (let name of Object.keys(ids)) {
            if (ids[name] !== undefined && previous[name] !== undefined && previous[name] !== ids[name]) {
              ids = null;
              break;
            }
            ids[name] ??= previous[name];
          }
        }
        index.set(key, ids);
      }
    }
  }
  return index;
}

export { createFoyerTransport };
