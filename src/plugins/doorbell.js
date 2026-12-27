// Nest Doorbell - HomeKit integration
// Part of homebridge-nest-accfactory
//
// Extends NestCamera with doorbell press handling, cooldowns and Quiet Time.
// Streaming, snapshots, recording and motion remain owned by the camera base class.
//
// Quiet Time suppresses HomeKit rings independently of the physical indoor chime;
// expiry is checked on each press because it may not arrive as a state update.
//
// Mark Hulskamp
'use strict';

// Define external modules
import NestCamera, { processRawData as processCameraRawData } from './camera.js';

// Define constants
import { DEVICE_TYPE, TIMERS } from '../consts.js';

export default class NestDoorbell extends NestCamera {
  static TYPE = DEVICE_TYPE.DOORBELL;
  static VERSION = '2026.12.27'; // Code version

  // Internal data only for this class
  #doorbellCooldownActive = false; // Flag to track if doorbell cooldown is active
  #lastDoorbellTime = 0; // Latest observed press, including suppressed presses.

  // Class functions
  onAdd() {
    // Pre-0.4.4 cleanup
    // Remove legacy chime switch from the Doorbell accessory
    this.accessory.services
      .filter((service) => service.UUID === this.hap.Service.Switch.UUID)
      .forEach((service) => {
        this.removeService(service);
      });
    // End of pre-0.4.4 cleanup
  }

  onUpdate(deviceData) {
    if (typeof deviceData !== 'object' || this.controller === undefined) {
      return;
    }

    // Check expiry on every press because Observe may not send a delta when Quiet Time ends.
    let quietTimeActive = deviceData.quiet_time_ends > Date.now() / 1000 ? true : false;
    let cooldown = deviceData.doorbellCooldown;
    if (cooldown === 0 && this.#doorbellCooldownActive === true) {
      this.removeTimer(TIMERS.DOORBELL_COOLDOWN.name);
      this.#doorbellCooldownActive = false;
    }

    let presses = (deviceData.events || [])
      .filter((event) => event.types.includes('doorbell') === true && Number.isFinite(event.start_time) === true && event.start_time > 0)
      .map((event) => (event.start_time < 1e12 ? event.start_time * 1000 : event.start_time));
    if (cooldown === 0) {
      // HomeGraph can return the newest press first. Give each new press in the batch a chance to ring.
      presses.sort((a, b) => a - b);
    }

    for (let eventTime of presses) {
      // History can repeat or extend an event after cooldown. Its start identifies
      // the press; consume suppressed presses too so they cannot ring later.
      if (eventTime <= this.#lastDoorbellTime) {
        continue;
      }
      this.#lastDoorbellTime = eventTime;

      // Handle doorbell event, should always be handled first
      if (this.#doorbellCooldownActive === false) {
        if (cooldown > 0) {
          this.addTimer(TIMERS.DOORBELL_COOLDOWN.name, {
            delay: cooldown * 1000,
            reset: true,
          });
          this.#doorbellCooldownActive = true;
        }

        if (quietTimeActive === true) {
          // Quiet Time suppresses HomeKit rings as well as upstream visitor announcements.
          this?.log?.warn?.('Doorbell rung at "%s" but quiet time is active', deviceData.description);
        }
        if (quietTimeActive === false) {
          this?.log?.info?.('Doorbell rung at "%s"', deviceData.description);
          this.controller.ringDoorbell();
        }

        // Record a doorbell press and unpress event to our history
        this.history(this.controller.doorbellService, { status: 1 }, { timegap: 2, force: true });
        this.history(this.controller.doorbellService, { status: 0 }, { timegap: 2, force: true });
      }
    }
  }

  async onTimer(message) {
    if (typeof message !== 'object') {
      return;
    }

    // Handle doorbell-specific cooldown expiry
    if (message?.timer === TIMERS.DOORBELL_COOLDOWN.name) {
      // Doorbell cooldown timer has completed, reset the cooldown active flag to allow for new doorbell events to be processed
      this.#doorbellCooldownActive = false;
    }
  }
}

// Doorbell extra field translation map
// Maps raw source data -> normalised doorbell-specific fields
// - fields: top-level raw fields this mapping depends on (for delta updates)
// - related: top-level raw fields on related objects this mapping depends on
// - translate: converts raw -> final normalised value
// - required: extends base camera required fields
const EXTRA_FIELD_MAP = {
  quiet_time_ends: {
    google: {
      fields: ['quiet_time_settings'],
      translate: ({ raw }) => Number(raw?.value?.quiet_time_settings?.quietTimeEnds?.seconds ?? 0),
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['quietTime.quietTimeEnabled', 'quietTime.endTime'],
      translate: ({ raw }) => {
        let enabled = raw.value['quietTime.quietTimeEnabled']?.boolean;
        let endTime = raw.value['quietTime.endTime']?.number;
        // End time is Unix seconds. An explicit disable overrides a retained expiry.
        if (enabled === false) {
          return 0;
        }
        return enabled === true && typeof endTime === 'number' && Number.isFinite(endTime) === true && endTime >= 0 ? endTime : undefined;
      },
    },
  },
};

export function processRawData(log, rawData, config, deviceType = undefined, changedData = undefined, context = undefined) {
  return processCameraRawData(log, rawData, config, deviceType, changedData, context, EXTRA_FIELD_MAP);
}

// Camera-family identity rules are shared; the registry supplies this plugin's type.
export { identifyDevice } from './camera.js';
