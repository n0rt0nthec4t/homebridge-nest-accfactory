// GoogleProtobufAPI
// Part of homebridge-nest-accfactory
//
// Owns one account's protobuf Observe/query/command transport and source cache.
// AccountSession supplies authentication and refresh; disconnect() retires this API
// without logging the account out. Observe resolves ACCEPTED/CONFIRMED precedence
// and rejects callbacks from replaced runs or transports.
//
// get() serves fields, weather, camera events and bounded snapshot refresh/download;
// set() validates device settings and commands. Snapshot waiters retire with the
// transport. Ingestion can run without a consumer; optional onData acknowledges
// cache changes independently of System's HomeKit delivery. Changes supply their
// resource kind, mapping identity and optional home bindings; location changes are
// enriched here before notifying consumers. Camera Foyer signalling
// belongs to the WebRTC transport, not this account transport.
//
// Code version 2026.12.26
// Mark Hulskamp

// Define node.js modules
import { setTimeout, clearTimeout } from 'node:timers';
import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import path from 'node:path';

// Define our modules
import { fetchWrapper } from '../fetchWrapper.js';
import { isNumeric, scaleValue, adjustTemperature } from '../utils.js';
import GrpcTransport from './grpctransport.js';
import { getProtoTypes } from '../protobuf.js';

// Define constants
import { ACCOUNT_TYPE, DATA_SOURCE, RESOURCE_KIND, PROTOBUF_RESOURCES, NEST_USER_AGENT, __dirname } from '../consts.js';

const SNAPSHOT_TIMEOUT = 7000;
const SNAPSHOT_FETCH_TIMEOUT = 3000;
const SNAPSHOT_WAIT_TIMEOUT = 3000;
const SNAPSHOT_MAX_BYTES = 8 * 1024 * 1024;

const API_STREAM_LOOP_INTERVAL = 1000;
const API_STREAM_RETRY_INITIAL = 5000;
const API_STREAM_RETRY_MAX = 60000;

// Traits required by settings UI discovery for structure topology, naming, identity and device capabilities.
const DISCOVERY_TRAIT_TYPES = new Set([
  'nest.trait.structure.StructureInfoTrait',
  'nest.trait.structure.StructureLocationTrait',
  'nest.trait.located.LocatedAnnotationsTrait',
  'nest.trait.service.DeviceInfoTrait',
  'weave.trait.description.DeviceIdentityTrait',
  'weave.trait.description.LabelSettingsTrait',
  'nest.trait.located.DeviceLocatedSettingsTrait',
  'nest.trait.product.camera.StreamingProtocolTrait',
  'nest.trait.resourcedirectory.RelatedResourcesTrait',
  'nest.trait.hvac.HeatLinkTrait',
  'nest.trait.hvac.HvacEquipmentCapabilitiesTrait',
  'nest.trait.hvac.RemoteComfortSensingSettingsTrait',
]);

// Keep established public event labels while the schemas use native enum names.
const CAMERA_HISTORY_EVENT_NAMES = {
  FACE_FAMILIAR: 'face',
  FACE_UNFAMILIAR: 'unfamiliar-face',
  MOVING_VEHICLE: 'vehicle',
  FACE: 'face-other',
  ANIMAL_OTHER: 'animal',
  TAMPER: 'ctd',
  DETERRENCE: 'cmdt',
  RECORDING_SMOKE_ALARM: 'unrecognized',
};

export default class GoogleProtobufAPI {
  resources = new Map(); // Source resource records maintained by this client.
  #options = {}; // Shared authentication, logging and optional change notification
  #snapshotWaiters = new Map(); // Pending image refreshes owned by this client.
  #observation = undefined; // Requested Observe lifecycle, including login and recovery.
  #timer = undefined;
  #retryDelay = undefined;

  // Authentication is shared; resource state and observation identity are local.
  // onData is optional. Consumers may return false or reject to retry delivery;
  // source data remains available through resources and get() independently.
  // discoveryOnly restricts Observe to discovery traits and skips forecast enrichment.
  constructor(options = {}) {
    this.#options = {
      session: options.session,
      uuid: options.uuid,
      log: options.log,
      onData: options.onData,
      cameraIds: options.cameraIds,
      discoveryOnly: options.discoveryOnly === true,
    };

    options.session?.on('authorised', () => {
      if (this.#observation !== undefined) {
        this.connect().catch((error) => options.log?.debug?.('Unable to connect Google protobuf API: %s', String(error)));
      }
    });
    options.session?.on('disconnect', () => {
      this.#stop(true);
    });
  }

  // Authenticate through the shared session, then start this API once.
  // Returning means startup was requested; resource data arrives through onData.
  async connect() {
    // Allocate the requested connection before login. An explicit disconnect or
    // a replaced run makes this particular login completion stale.
    let observation = (this.#observation ??= {});
    let authorised = await this.#options.session?.connect();
    if (authorised !== true) {
      throw new Error('Unable to authenticate account');
    }

    if (this.#observation !== observation) {
      return;
    }

    let { uuid, log, session } = this.#options;
    let account = session.account;

    // A transport on this run means Observe is already active. Repeated
    // connect calls and the shared authorised event must not start Observe twice.
    if (account.authorised !== true || observation.transport !== undefined) {
      return;
    }

    // The observation owns its transport. Authentication remains owned by the
    // shared session, whose current credentials are read for every request.
    observation.transport = new GrpcTransport({
      log,
      protoPath: path.join(__dirname, 'protobuf/root.proto'),
      endpointHost: 'https://' + account.grpcEndpointHost,
      uuid,
      userAgent: NEST_USER_AGENT,
      getAuthHeader: () => {
        let token = session.account.authorised === true ? session.account.token : undefined;
        return typeof token === 'string' && token.trim() !== '' ? 'Basic ' + token : '';
      },
    });

    return await this.#observe();
  }

  // An explicit disconnect also prevents session refresh from reopening this API.
  // The other API can continue using the account and its refresh scheduler.
  disconnect() {
    this.#stop();
  }

  #stop(reconnect = false) {
    let observation = this.#observation;
    // Recovery retains a fresh pending connection; explicit disconnect clears it.
    // Both invalidate replies and queued work belonging to the previous run.
    this.#observation = reconnect === true && observation !== undefined ? {} : undefined;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#retryDelay = undefined;
    observation?.transport?.release?.();

    // A snapshot may be waiting for an Observe update from this transport.
    // Resolve it without an image so it can use its existing fallback URL.
    for (let waiter of this.#snapshotWaiters.keys()) {
      waiter();
    }

    this.#snapshotWaiters.clear();
  }

  async #observe() {
    let { log, session } = this.#options;
    let account = session.account;
    let observation = this.#observation;
    let grpcTransport = observation?.transport;

    // Account identity and this exact run must both survive asynchronous work.
    let isCurrent = () => observation !== undefined && this.#observation === observation && account.authorised === true;
    let observeFailed = false;

    // A scheduled retry can outlive disconnect or account shutdown.
    if (grpcTransport === undefined || isCurrent() !== true) {
      return;
    }

    // Build the observed trait list from the loaded schemas. Legacy Nest logins omit
    // camera/doorbell traits; Google logins also include Google camera traits.
    let observeTraitsList = getProtoTypes(path.join(__dirname, 'protobuf/root.proto'), log)
      .filter((type) => {
        // Nested messages describe commands, responses and events, not resource traits.
        // Completing a trait's schema must not subscribe its payload definitions.
        if (type.parent?.fields !== undefined) {
          return false;
        }
        return (
          (account.type === ACCOUNT_TYPE.NEST &&
            type.fullName.startsWith('.nest.trait.product.camera') === false &&
            type.fullName.startsWith('.nest.trait.product.doorbell') === false &&
            (type.fullName.startsWith('.nest.trait') === true || type.fullName.startsWith('.weave.') === true)) ||
          ([ACCOUNT_TYPE.GOOGLE, ACCOUNT_TYPE.GOOGLE_HOME].includes(account.type) === true &&
            (type.fullName.startsWith('.nest.trait') === true ||
              type.fullName.startsWith('.weave.') === true ||
              type.fullName.startsWith('.google.trait.product.camera') === true))
        );
      })
      .map((type) => ({
        traitType: type.fullName.replace(/^\.*|\.*$/g, ''),
      }));

    // Observe expects each trait type once, even when schema discovery overlaps.
    observeTraitsList = [...new Map(observeTraitsList.map((entry) => [entry.traitType, entry])).values()];
    if (this.#options.discoveryOnly === true) {
      observeTraitsList = observeTraitsList.filter((entry) => DISCOVERY_TRAIT_TYPES.has(entry.traitType) === true);
    }

    // If protobuf support is unavailable or no observable traits were found,
    // do not start the observe loop. Retrying every second would only create
    // noise until the underlying protobuf load problem is fixed.
    if (observeTraitsList.length === 0) {
      log?.warn?.('Google API observe cannot start for account "%s" because no observable protobuf traits were loaded', account.name);

      return;
    }

    // Track initial discovery completion only on discovery-only UI connections.
    let discovery = this.#options.discoveryOnly === true ? { stage: 'initial', traits: new Map() } : undefined;

    grpcTransport
      .observe(
        'nestlabs.gateway.v2.',
        'GatewayService',
        'Observe',
        { stateTypes: ['CONFIRMED', 'ACCEPTED'], traitTypeParams: observeTraitsList },
        async (message) => {
          // A released Observe stream can still finish a queued callback.
          // Only the active account transport may mutate the cache or remove accessories.
          if (isCurrent() !== true) {
            return;
          }

          // Retry a rejected consumer notification before publishing later data.
          // Keep the original removal records even though the source cache owns them already.
          if (observation.pending !== undefined) {
            let accepted = await this.#options.onData?.(observation.pending);
            if (isCurrent() !== true) {
              return;
            }
            if (accepted === false) {
              throw new Error('Google resource batch was not accepted');
            }
            observation.pending = undefined;
          }

          let observeResponses = Array.isArray(message?.observeResponse) === true ? message.observeResponse : [message].filter(Boolean);
          let changes = []; // Ordered source patches for local storage and consumer notification

          // Resource status can remove an existing device immediately. Additions
          // wait for trait data so device modules can check required fields before
          // System constructs an accessory.
          for (let observeResponse of observeResponses) {
            if (discovery !== undefined) {
              let hasMetas =
                Array.isArray(observeResponse?.resourceMetas) === true || observeResponse?.initialResourceMetasContinue === true;
              let hasTraits =
                Array.isArray(observeResponse?.traitStates) === true || Array.isArray(observeResponse?.traitOperationLists) === true;
              // Proto3 omits empty repeated fields and false booleans, so an empty first frame
              // before any trait state represents a completed empty metadata snapshot.
              if (hasMetas === true || (discovery.stage === 'initial' && hasTraits === false && discovery.traits.size === 0)) {
                discovery.stage = observeResponse?.initialResourceMetasContinue === true ? 'paging' : 'complete';
              }
            }

            // resourceMetas
            if (Array.isArray(observeResponse?.resourceMetas) === true) {
              for (let resource of observeResponse.resourceMetas) {
                if (
                  resource.status === 'REMOVED' &&
                  (resource.resourceId.startsWith('STRUCTURE_') === true || resource.resourceId.startsWith('DEVICE_') === true)
                ) {
                  changes.push({ resourceId: resource.resourceId, remove: true, notify: true });
                  if (discovery !== undefined) {
                    let prefix = resource.resourceId + '/';
                    for (let key of discovery.traits.keys()) {
                      if (key.startsWith(prefix) === true) {
                        discovery.traits.delete(key);
                      }
                    }
                  }
                } else if (
                  discovery !== undefined &&
                  (resource.resourceId.startsWith('STRUCTURE_') === true || resource.resourceId.startsWith('DEVICE_') === true) &&
                  Array.isArray(resource.traitMetas) === true
                ) {
                  for (let traitMeta of resource.traitMetas) {
                    if (
                      DISCOVERY_TRAIT_TYPES.has(traitMeta.type) === true &&
                      typeof traitMeta.traitLabel === 'string' &&
                      traitMeta.traitLabel !== ''
                    ) {
                      let key = resource.resourceId + '/' + traitMeta.traitLabel;
                      if (discovery.traits.has(key) === false) {
                        discovery.traits.set(key, true);
                      }
                    }
                  }
                }
              }
            }

            // traitStates
            if (Array.isArray(observeResponse?.traitStates) === true) {
              // Tidy up our received trait states. This ensures we only have one status for the trait in the data we process
              // We'll favour a trait with accepted status over the same with confirmed status
              let traits = observeResponse.traitStates;
              let acceptedKeys = new Set(
                traits
                  .filter((trait) => trait.stateTypes.includes('ACCEPTED') === true)
                  .map((trait) => trait.traitId.resourceId + '/' + trait.traitId.traitLabel),
              );

              observeResponse.traitStates = [
                ...traits.filter((trait) => acceptedKeys.has(trait.traitId.resourceId + '/' + trait.traitId.traitLabel) === false),
                ...traits.filter((trait) => trait.stateTypes.includes('ACCEPTED') === true),
              ];

              for (let trait of observeResponse.traitStates) {
                if (isCurrent() !== true) {
                  return;
                }

                let resourceId = trait.traitId.resourceId;
                let traitLabel = trait.traitId.traitLabel;
                let patchValues = trait?.patch?.values ?? {};

                if (
                  discovery !== undefined &&
                  (resourceId.startsWith('STRUCTURE_') === true || resourceId.startsWith('DEVICE_') === true)
                ) {
                  discovery.traits.set(resourceId + '/' + traitLabel, false);
                }

                // Preserve scalar injected fields; copy object traits before stripping metadata.
                if (patchValues !== null && typeof patchValues === 'object') {
                  patchValues = { ...patchValues };
                  delete patchValues['@type'];
                }

                let change = { resourceId, value: { [traitLabel]: patchValues }, fields: new Set([traitLabel]) };

                changes.push(change);

                // Associate configured homes with their protobuf resource IDs.
                if (
                  resourceId.startsWith('STRUCTURE_') === true &&
                  traitLabel === 'structure_info' &&
                  (patchValues?.name?.trim?.() ?? '') !== ''
                ) {
                  change.home = {
                    name: patchValues.name,
                    values: { protobuf_home_uuid: resourceId },
                  };
                }
              }
            }
          }

          if (isCurrent() !== true) {
            return;
          }

          // Commit source state before notifying consumers. Standalone clients do
          // not require System or a listener to maintain discovery and command data.
          for (let change of changes) {
            // Mappers consume native trait relationships; only notification metadata
            // describes their view identity and resource kind to the coordinator.
            change.kind = change.resourceId.split('_', 1)[0];
            change.mappingId = change.resourceId;
            if (change.remove === true) {
              let read = observation.cameraEvents?.get(change.resourceId);
              if (read !== undefined) {
                read.retired = true;
                observation.cameraEvents.delete(change.resourceId);
              }
              this.resources.delete(change.resourceId);
            } else {
              this.resources.set(change.resourceId, {
                source: DATA_SOURCE.PROTOBUF,
                value: { ...this.resources.get(change.resourceId)?.value, ...change.value },
              });
            }
          }

          // Image requests use this client's committed state immediately; an
          // optional consumer must not delay snapshot completion.
          for (let change of changes) {
            let image = change.value?.upload_live_image;

            if (image !== undefined) {
              for (let [waiter, deviceId] of this.#snapshotWaiters) {
                // A waiter stays registered when its freshness check rejects this image.
                if (deviceId === change.resourceId && waiter(image) !== false) {
                  this.#snapshotWaiters.delete(waiter);
                }
              }
            }
          }

          // Enrich structure changes after committing source traits and resolving
          // snapshot waiters. Weather I/O must not hold up an image in this frame.
          // Observe callbacks are serialized by GrpcTransport; retired runs cannot
          // publish or attach a late forecast to a replacement subscription.
          for (let change of changes) {
            let location = change.value?.structure_location;
            if (
              this.#options.discoveryOnly !== true &&
              change.kind === RESOURCE_KIND.STRUCTURE &&
              (location?.postalCode?.value?.trim?.() ?? '') !== '' &&
              (location?.countryCode?.value?.trim?.() ?? '') !== ''
            ) {
              let weather = await this.#getWeather(change.resourceId, location.postalCode.value, location.countryCode.value);
              if (isCurrent() !== true) {
                return;
              }
              if (weather !== undefined) {
                change.value.weather = weather;
                change.fields.add('weather');
                let resource = this.resources.get(change.resourceId);
                resource.value = { ...resource.value, weather };
              }
            }
          }

          let discoveryComplete = false;
          let discoveryPending = false;
          if (discovery !== undefined && discovery.stage !== 'initial') {
            let hasPending = false;
            for (let pending of discovery.traits.values()) {
              if (pending === true) {
                hasPending = true;
                break;
              }
            }
            if (discovery.stage === 'complete' && hasPending === false) {
              discoveryComplete = true;
              discovery = undefined;
            } else {
              discoveryPending = true;
            }
          }

          // A failed consumer keeps one notification for retry, independently
          // of the source cache and image requests that already accepted it.
          let notification = {
            source: DATA_SOURCE.PROTOBUF,
            changes,
            ...(discoveryComplete === true ? { discoveryComplete: true } : {}),
            ...(discoveryPending === true ? { discoveryPending: true } : {}),
            isCurrent,
          };
          try {
            let committed = await this.#options.onData?.(notification);
            if (committed === false && changes.length > 0) {
              observation.pending = notification;
            }
          } catch (error) {
            if (changes.length > 0) {
              observation.pending = notification;
            }
            throw error;
          }

          if (isCurrent() === true) {
            this.#retryDelay = undefined;
          }
        },
      )
      .then((result) => {
        // gRPC failures normally resolve with a status rather than reject.
        observeFailed = result.status !== 0;

        // Expired/revoked credentials need account reauthentication, not another
        // Observe request with the same token. A retired transport must not
        // invalidate credentials installed by a refresh while it was closing.
        if (result.status === GrpcTransport.STATUS.UNAUTHENTICATED && isCurrent() === true) {
          this.#options.session?.markUnauthorised('google-api-' + result.status);
        }
      })
      .catch((error) => {
        observeFailed = true;

        log?.debug?.(
          'Google API observe failed for account "%s": %s',
          account.name,
          typeof error?.message === 'string' ? error.message : String(error),
        );
      })
      .finally(() => {
        // Completion can arrive after refresh released this transport. Only the
        // current Observe run may choose the next retry deadline.
        if (isCurrent() === true) {
          let observeDelay = API_STREAM_LOOP_INTERVAL;

          if (observeFailed === true) {
            observeDelay =
              Number.isFinite(this.#retryDelay) === true && this.#retryDelay > 0
                ? Math.min(this.#retryDelay * 2, API_STREAM_RETRY_MAX)
                : API_STREAM_RETRY_INITIAL;

            this.#retryDelay = observeDelay;
          }

          clearTimeout(this.#timer);
          this.#timer = setTimeout(() => {
            this.#timer = undefined;
            if (isCurrent() === true) {
              this.#observe();
            }
          }, observeDelay);
        }
      });
  }

  // values contains Google setting names, e.g. { temperature_scale: 'C' }.
  // Success resolves without a value; SET does not mutate the committed cache.
  // AggregateError can mean partial cloud success; subscriptions reconcile actual state.
  async set(resourceId, values) {
    let account = this.#options.session?.account;

    // Reject malformed requests before resource lookup or network work.
    if (
      typeof resourceId !== 'string' ||
      resourceId.trim() === '' ||
      typeof values !== 'object' ||
      values === null ||
      Array.isArray(values) === true ||
      account?.authorised !== true
    ) {
      throw new Error('SET requires valid parameters and an authorised device account');
    }

    let resource = this.resources.get(resourceId);

    if (typeof resource !== 'object' || resource === null || resource.source !== DATA_SOURCE.PROTOBUF) {
      throw new Error('SET requires an available authorised device account');
    }

    if (this.#observation?.transport === undefined) {
      throw new Error('Google command transport is unavailable');
    }

    // Bind every field and acknowledgement to the run that accepted this SET.
    // Ordinary Observe updates may replace trait records; compare device identity,
    // not object references, so telemetry does not cancel a valid command.
    let observation = this.#observation;
    let token = account.token;
    let identity = resource.value.device_identity?.serialNumber;
    let type = resource.value.device_info?.typeName;
    let home = resource.value.device_info?.pairerId?.resourceId;
    let isCurrent = () => {
      let current = this.resources.get(resourceId);
      return (
        this.#observation === observation &&
        this.#options.session.account === account &&
        account.authorised === true &&
        account.token === token &&
        current?.source === DATA_SOURCE.PROTOBUF &&
        current.value.device_identity?.serialNumber === identity &&
        current.value.device_info?.typeName === type &&
        current.value.device_info?.pairerId?.resourceId === home
      );
    };

    // Cloud writes are independent and cannot be rolled back as a group. Attempt
    // later settings after a failure, then report any partial success to the caller.
    let failures = [];
    // Eco exit and a requested normal mode form an ordered, dependent write.
    // Other fields retain the API's existing independent/partial-success behavior.
    let modeChangeFailed = false;
    let settings = {
      ...(Object.hasOwn(values, 'eco_mode') === true ? { eco_mode: values.eco_mode } : {}),
      ...(Object.hasOwn(values, 'hvac_mode') === true ? { hvac_mode: values.hvac_mode } : {}),
      ...values,
    };
    let appliedTraits = new Map(); // Successful writes in this SET; Observe remains the authoritative cache writer.
    for (let [key, value] of Object.entries(settings)) {
      try {
        if (isCurrent() !== true) {
          throw new Error('Device setting belongs to a retired session or device');
        }
        if (
          modeChangeFailed === true &&
          ['hvac_mode', 'target_temperature', 'target_temperature_low', 'target_temperature_high'].includes(key) === true
        ) {
          throw new Error('Thermostat mode change failed; dependent setting was not sent');
        }
        let handled = false;

        // An awaited write can allow Observe to change the selected resource.
        let currentResource = this.resources.get(resourceId);

        if (currentResource?.source === DATA_SOURCE.PROTOBUF && this.#observation?.transport !== undefined) {
          // The fan-state command consumes these fields together, regardless of
          // property order. Invalid companions prevent that command being built.
          if (['fan_duration', 'fan_timer_speed'].includes(key) === true && Object.hasOwn(values, 'fan_state') === true) {
            continue;
          }
          // Zero retains the current fan stage; do not replay a stale cached speed.
          if (key === 'fan_timer_speed' && isNumeric(value, { type: 'integer', min: 0, max: 3 }) === true && Number(value) === 0) {
            continue;
          }

          let { update, command } = this.#buildSetting(resourceId, key, value, values, currentResource, appliedTraits);

          // Submit the trait update for this setting and verify Google accepted it.
          if (update !== undefined) {
            let grpcResult = await observation.transport.command('nestlabs.gateway.v1.', 'TraitBatchApi', 'BatchUpdateState', {
              batchUpdateStateRequest: [update],
            });
            let commandResponse = Array.isArray(grpcResult?.data) === true ? grpcResult.data[0] : undefined;
            let operation = commandResponse?.traitOperations?.[0];

            if (
              isCurrent() !== true ||
              grpcResult?.status !== 0 ||
              operation?.progress !== 'COMPLETE' ||
              (operation?.status?.code ?? 0) !== 0
            ) {
              throw new Error('Google API rejected setting "' + key + '"');
            }

            // Later fields targeting this trait must include this accepted write,
            // even when Observe has not echoed it yet. Failed writes stay out.
            appliedTraits.set(update.traitRequest.resourceId + '/' + update.traitRequest.traitLabel, update.state.value);
          }

          // Submit resource commands separately and verify each operation completed.
          if (command !== undefined) {
            let grpcResult = await observation.transport.command('nestlabs.gateway.v1.', 'ResourceApi', 'SendCommand', command);
            let commandResponse = Array.isArray(grpcResult?.data) === true ? grpcResult.data[0] : undefined;
            let operation = commandResponse?.traitOperations?.[0];

            if (
              isCurrent() !== true ||
              grpcResult?.status !== 0 ||
              operation?.progress !== 'COMPLETE' ||
              (operation?.status?.code ?? 0) !== 0
            ) {
              throw new Error('Google API rejected setting "' + key + '"');
            }
          }

          handled = update !== undefined || command !== undefined;
        }

        // Unknown settings must reject: a successful no-op would let the caller
        // commit local state for a change that was never sent to the device.
        if (handled !== true) {
          throw new Error('Invalid or unsupported setting "' + key + '" for this device');
        }
      } catch (error) {
        if (key === 'hvac_mode' || (key === 'eco_mode' && value?.toUpperCase?.() === 'OFF')) {
          modeChangeFailed = true;
        }
        failures.push(error);
        this.#options.log?.debug?.(
          'Failed processing set request for key "%s" on device uuid "%s". Error was "%s"',
          key,
          resourceId,
          typeof error?.message === 'string' ? error.message : String(error),
        );
        // A retired SET must not resume its remaining fields on a replacement run.
        if (isCurrent() !== true) {
          break;
        }
      }
    }

    // Attempt every setting, then reject the request if any field failed so HomeKitDevice
    // does not commit the full local update. Subscription data reconciles successful cloud changes.
    if (failures.length > 0) {
      throw new AggregateError(failures, 'One or more device settings were rejected');
    }
  }

  #buildSetting(resourceId, key, value, values, resource, appliedTraits) {
    // Return protocol requests for one setting; set() owns execution and errors.
    // Settings below choose either a trait-state update or a resource command.
    // Most target this device; light, sensor selection and vacation mode resolve
    // a related service, parent thermostat or structure instead. Unmatched or
    // invalid settings leave both requests empty and are rejected by set().
    // Clone committed traits or earlier accepted writes from this SET so changing
    // one field preserves its siblings without mutating the shared resource cache.
    let timestamp = (milliseconds) => ({
      // Derive both protobuf timestamp fields from the same millisecond value.
      seconds: Math.floor(milliseconds / 1000),
      nanos: (milliseconds % 1000) * 1e6,
    });

    let updateElement = {
      traitRequest: {
        resourceId,
        traitLabel: '',
        requestId: crypto.randomUUID(),
      },
      state: {
        type_url: '',
        value: {},
      },
      stateMask: { paths: [] },
    };
    let commandElement = {
      resourceRequest: {
        resourceId,
        requestId: crypto.randomUUID(),
      },
      resourceCommands: [],
    };

    // Build a trait update from an earlier accepted write, an explicit related
    // resource value, or this device's committed trait, in that order.
    let setUpdateTrait = (traitLabel, typeURL, traitValue = undefined, updates = undefined) => {
      updateElement.traitRequest.traitLabel = traitLabel;
      updateElement.state.type_url = typeURL;

      // A later field can update the same trait before Observe reflects the
      // earlier write. Carry only accepted changes forward, without mutating raw data.
      let traitKey = updateElement.traitRequest.resourceId + '/' + traitLabel;

      if (appliedTraits.has(traitKey) === true) {
        traitValue = appliedTraits.get(traitKey);
      } else if (traitValue === undefined) {
        traitValue = resource?.value?.[traitLabel];
      }

      updateElement.state.value = typeof traitValue === 'object' && traitValue !== null ? structuredClone(traitValue) : {};

      // Mask paths use backend protobuf descriptor names, not JavaScript keys.
      // Only changed fields may be applied: observed companions can lag accepted
      // writes or external controls. The source cache remains Observe-owned.
      if (typeof updates === 'object' && updates !== null) {
        Object.assign(updateElement.state.value, updates);
        updateElement.stateMask.paths.push(
          ...Object.keys(updates).map((field) => field.replace(/[A-Z]/g, (letter) => '_' + letter.toLowerCase())),
        );
      }
    };

    // Build a command for this device, or an explicitly selected related resource.
    let setCommandTrait = (traitLabel, typeURL, commandValue, targetResourceId = resourceId) => {
      commandElement.resourceRequest.resourceId = targetResourceId;
      commandElement.resourceCommands = [
        {
          traitLabel,
          command: {
            type_url: typeURL,
            value: commandValue,
          },
        },
      ];
    };

    // Select one setting, then validate its value and construct its protocol request.
    switch (key) {
      case 'eco_mode':
        // Map the plugin's Eco state to the protobuf command enum. HomeKitDevice
        // applies a successful SET locally; Observe supplies the actual device state.
        if (typeof value === 'string' && ['OFF', 'MANUAL', 'AUTO'].includes(value.toUpperCase()) === true) {
          setCommandTrait('eco_mode_state', 'type.nestlabs.com/nest.trait.hvac.EcoModeStateTrait.EcoModeChangeRequest', {
            ecoMode: {
              OFF: 'ECO_MODE_INACTIVE',
              MANUAL: 'ECO_MODE_MANUAL_ECO',
              AUTO: 'ECO_MODE_AUTO_ECO',
            }[value.toUpperCase()],
            ecoModeActor: {
              method: 'HVAC_ACTOR_METHOD_IOS',
              originator: { resourceId },
              timeOfAction: timestamp(Date.now()),
            },
            setAll: false,
          });
        }
        break;

      case 'hvac_mode':
      case 'target_temperature':
      case 'target_temperature_low':
      case 'target_temperature_high':
        if (key === 'hvac_mode') {
          if (typeof value !== 'string' || ['OFF', 'COOL', 'HEAT', 'RANGE'].includes(value.toUpperCase()) !== true) {
            break;
          }
        } else if (isNumeric(value) !== true) {
          break;
        }

        if (
          key === 'hvac_mode' ||
          resource?.value?.eco_mode_state?.ecoMode === 'ECO_MODE_INACTIVE' ||
          values.eco_mode?.toUpperCase?.() === 'OFF'
        ) {
          // A compound Eco Off is sent first and must succeed. Its following
          // targets use the normal trait even before Observe echoes the exit.
          setUpdateTrait('target_temperature_settings', 'type.nestlabs.com/nest.trait.hvac.TargetTemperatureSettingsTrait');

          let setpointType = updateElement.state.value.targetTemperature?.setpointType;
          let setHeatingTarget =
            ['target_temperature_low', 'target_temperature'].includes(key) === true &&
            ['SET_POINT_TYPE_HEAT', 'SET_POINT_TYPE_RANGE'].includes(setpointType) === true;
          let setCoolingTarget =
            ['target_temperature_high', 'target_temperature'].includes(key) === true &&
            ['SET_POINT_TYPE_COOL', 'SET_POINT_TYPE_RANGE'].includes(setpointType) === true;

          // Do not report success for an actor-only update to the wrong target.
          if (key !== 'hvac_mode' && setHeatingTarget !== true && setCoolingTarget !== true) {
            throw Object.assign(new Error('Temperature setting "' + key + '" is unavailable in the current mode'), {
              code: 'ERR_THERMOSTAT_MODE_CONFLICT',
            });
          }

          if (setHeatingTarget === true) {
            updateElement.state.value.targetTemperature.heatingTarget = { value: Number(value) };
            updateElement.stateMask.paths.push('target_temperature.heating_target');
          }

          if (setCoolingTarget === true) {
            updateElement.state.value.targetTemperature.coolingTarget = { value: Number(value) };
            updateElement.stateMask.paths.push('target_temperature.cooling_target');
          }

          if (key === 'hvac_mode' && value.toUpperCase() !== 'OFF') {
            updateElement.state.value.targetTemperature.setpointType = 'SET_POINT_TYPE_' + value.toUpperCase();
            updateElement.state.value.enabled = { value: true };
            updateElement.stateMask.paths.push('target_temperature.setpoint_type', 'enabled');
          }

          if (key === 'hvac_mode' && value.toUpperCase() === 'OFF') {
            updateElement.state.value.enabled = { value: false };
            updateElement.stateMask.paths.push('enabled');
          }

          // Attribute the request using the Nest client actor fields expected by
          // this trait, with the target resource as the originator.
          updateElement.state.value.targetTemperature.currentActorInfo = {
            method: 'HVAC_ACTOR_METHOD_IOS',
            originator: { resourceId },
            timeOfAction: timestamp(Date.now()),
          };
          updateElement.stateMask.paths.push('target_temperature.current_actor_info');
        } else {
          // Saved Eco limits are configuration, never ordinary HomeKit targets.
          throw Object.assign(new Error('Normal temperatures require Eco Off'), {
            code: 'ERR_ECO_TEMPERATURE_READ_ONLY',
          });
        }
        break;

      case 'ntp_green_led_enable':
        if (typeof value === 'boolean' && resource?.value?.night_time_promise_settings?.constructor === Object) {
          // Nightly Promise owns the green LED; mask only its enable flag so
          // the existing brightness remains unchanged, including when disabled.
          setUpdateTrait(
            'night_time_promise_settings',
            'type.nestlabs.com/nest.trait.product.protect.NightTimePromiseSettingsTrait',
            undefined,
            { greenLedEnabled: value },
          );
        }
        break;

      case 'temperature_scale':
        if (typeof value === 'string' && ['C', 'F'].includes(value.toUpperCase()) === true) {
          // Set the temperature scale on the target thermostat
          setUpdateTrait('display_settings', 'type.nestlabs.com/nest.trait.hvac.DisplaySettingsTrait', undefined, {
            temperatureScale: value.toUpperCase() === 'F' ? 'TEMPERATURE_SCALE_F' : 'TEMPERATURE_SCALE_C',
          });
        }
        break;

      case 'temperature_lock':
        if (typeof value === 'boolean') {
          // Set lock mode on the target thermostat
          setUpdateTrait('temperature_lock_settings', 'type.nestlabs.com/nest.trait.hvac.TemperatureLockSettingsTrait', undefined, {
            enabled: value,
          });
        }
        break;

      case 'fan_state':
        if (
          typeof value === 'boolean' &&
          isNumeric(values.fan_duration, { min: 0 }) === true &&
          (values.fan_timer_speed === undefined || isNumeric(values.fan_timer_speed, { type: 'integer', min: 0, max: 3 }) === true)
        ) {
          // Set fan mode on the target thermostat, including runtime if turning on
          setUpdateTrait('fan_control_settings', 'type.nestlabs.com/nest.trait.hvac.FanControlSettingsTrait');
          updateElement.state.value.timerEnd = value === true ? timestamp(Date.now() + Number(values.fan_duration) * 1000) : timestamp(0);
          updateElement.stateMask.paths.push('timer_end');
          if (values?.fan_timer_speed !== undefined && Number(values.fan_timer_speed) !== 0) {
            // A zero speed retains the current stage. fan_state owns the combined
            // on/off, duration and optional speed update for this request.
            updateElement.state.value.timerSpeed = 'FAN_SPEED_SETTING_STAGE' + Number(values.fan_timer_speed);
            updateElement.stateMask.paths.push('timer_speed');
          }
        }
        break;

      case 'fan_timer_speed':
        if (isNumeric(value, { type: 'integer', min: 0, max: 3 }) === true) {
          // Set fan speed on the target thermostat only if we're not changing fan on/off state also
          setUpdateTrait('fan_control_settings', 'type.nestlabs.com/nest.trait.hvac.FanControlSettingsTrait');
          updateElement.state.value.timerSpeed = 'FAN_SPEED_SETTING_STAGE' + Number(value);
          updateElement.stateMask.paths.push('timer_speed');
        }
        break;

      case 'streaming_enabled':
        if (typeof value === 'boolean') {
          // Camera power uses the recording toggle trait, rather than a live-session
          // command. Carry the change reason and timestamp with the requested state.
          setUpdateTrait('recording_toggle_settings', 'type.nestlabs.com/nest.trait.product.camera.RecordingToggleSettingsTrait');
          updateElement.state.value.targetCameraState = value === true ? 'CAMERA_ON' : 'CAMERA_OFF';
          updateElement.state.value.changeModeReason = 2;
          updateElement.state.value.settingsUpdated = timestamp(Date.now());
          updateElement.stateMask.paths.push('target_camera_state', 'change_mode_reason', 'settings_updated');
        }
        break;

      case 'video_rotation':
        if ([0, 180].includes(value) === true && resource?.value?.rotate_image_settings?.constructor === Object) {
          // Rotate at the camera, leaving the media pipeline unchanged.
          setUpdateTrait(
            'rotate_image_settings',
            'type.nestlabs.com/nest.trait.product.camera.RotateImageSettingsTrait',
            undefined,
            { rotateImageDegrees: 'ROTATE_IMAGE_DEGREES_' + value },
          );
        }
        break;

      case 'night_vision_mode':
        if (['auto', 'on', 'off'].includes(value) === true && resource?.value?.night_vision_settings?.constructor === Object) {
          // Update only the mode; Observe supplies the camera's resulting state.
          setUpdateTrait(
            'night_vision_settings',
            'type.nestlabs.com/nest.trait.product.camera.NightVisionSettingsTrait',
            undefined,
            { nightVisionMode: 'NIGHT_VISION_MODE_' + value.toUpperCase() },
          );
        }
        break;

      case 'status_led_brightness':
        if (['auto', 'low', 'high'].includes(value) === true && resource?.value?.status_led_settings?.constructor === Object) {
          // The LED trait owns brightness; apply only its reported enum field.
          setUpdateTrait(
            'status_led_settings',
            'type.nestlabs.com/nest.trait.product.camera.StatusLEDSettingsTrait',
            undefined,
            { statusLedBrightnessLevel: 'STATUS_LED_BRIGHTNESS_LEVEL_' + value.toUpperCase() },
          );
        }
        break;

      case 'audio_enabled':
        if (typeof value === 'boolean') {
          // Enable/disable microphone on camera/doorbell
          setUpdateTrait('microphone_settings', 'type.nestlabs.com/nest.trait.audio.MicrophoneSettingsTrait', undefined, {
            enableMicrophone: value,
          });
        }
        break;

      case 'light_enabled':
        if (typeof value === 'boolean' && typeof resource?.value?.related_resources?.relatedResources === 'object') {
          // Floodlight power belongs to the related Aziz service, while brightness
          // below belongs to the camera's floodlight settings trait.
          let serviceUUID = Object.values(resource.value.related_resources.relatedResources).find(
            (resource) =>
              resource?.resourceTypeName?.resourceName === 'google.resource.AzizResource' &&
              resource?.resourceId?.resourceId?.startsWith('SERVICE_') === true,
          )?.resourceId?.resourceId;

          if ((serviceUUID ?? '') !== '') {
            setCommandTrait('on_off', 'type.nestlabs.com/weave.trait.actuator.OnOffTrait.SetStateRequest', { on: value }, serviceUUID);
          }
        }
        break;

      case 'light_brightness':
        if (isNumeric(value, { min: 0, max: 100 }) === true) {
          // Set light brightness on supported camera devices. Needs to be scaled to 0-10 for the API
          setUpdateTrait('floodlight_settings', 'type.nestlabs.com/google.trait.product.camera.FloodlightSettingsTrait', undefined, {
            brightnessLevel: scaleValue(Number(value), 0, 100, 0, 10),
          });
        }
        break;

      case 'active_sensor': {
        if (typeof value !== 'boolean') {
          break;
        }
        // A thermostat owns the settings; a remote sensor resolves its parent within this account.
        let parent =
          resource.value?.remote_comfort_sensing_settings !== undefined
            ? [resourceId, resource]
            : [...this.resources].find(
                ([, candidate]) =>
                  candidate.source === DATA_SOURCE.PROTOBUF &&
                  candidate.value?.remote_comfort_sensing_settings?.associatedRcsSensors?.some(
                    (sensor) => sensor.deviceId?.resourceId === resourceId,
                  ) === true,
              );
        if (parent === undefined) {
          break;
        }
        let settings = parent[1].value.remote_comfort_sensing_settings;
        // Off must identify the selected remote sensor; it cannot clear the thermostat or a replacement sensor.
        if (value === false && (parent[0] === resourceId || settings.activeRcsSelection?.activeRcsSensor?.resourceId !== resourceId)) {
          throw new Error('Cannot deselect a sensor that is not the active temperature sensor');
        }
        let remote = parent[0] !== resourceId && value === true;
        updateElement.traitRequest.resourceId = parent[0];
        setUpdateTrait('remote_comfort_sensing_settings', 'type.nestlabs.com/nest.trait.hvac.RemoteComfortSensingSettingsTrait', settings);
        // Override an existing schedule for remote selection; hold the internal sensor when selected.
        updateElement.state.value.rcsControlMode =
          remote === true && ['RCS_CONTROL_MODE_SCHEDULE', 'RCS_CONTROL_MODE_SCHEDULE_OVERRIDE'].includes(settings.rcsControlMode) === true
            ? 'RCS_CONTROL_MODE_SCHEDULE_OVERRIDE'
            : 'RCS_CONTROL_MODE_HOLD';
        updateElement.state.value.activeRcsSelection =
          remote === true
            ? { rcsSourceType: 'RCS_SOURCE_TYPE_SINGLE_SENSOR', activeRcsSensor: { resourceId } }
            : { rcsSourceType: 'RCS_SOURCE_TYPE_BACKPLATE' };
        updateElement.stateMask.paths.push('rcs_control_mode', 'active_rcs_selection');
        break;
      }

      case 'hot_water_boost_active':
        if (
          typeof value === 'object' &&
          value !== null &&
          typeof value.state === 'boolean' &&
          (value.time === undefined || isNumeric(value.time, { min: 0 }) === true) &&
          resource?.value?.hvac_equipment_capabilities?.hasHotWaterControl === true
        ) {
          // Boost and water temperature share one trait. Preserve its other fields
          // and use an absolute expiry, or zero to cancel; default boost is 30 minutes.
          setUpdateTrait('hot_water_settings', 'type.nestlabs.com/nest.trait.hvac.HotWaterSettingsTrait');

          let boostTime = value.time === undefined ? 30 * 60 : Number(value.time);

          updateElement.state.value.boostTimerEnd = value?.state === true ? timestamp(Date.now() + boostTime * 1000) : timestamp(0);
          updateElement.stateMask.paths.push('boost_timer_end');
        }
        break;

      case 'hot_water_temperature':
        if (isNumeric(value) === true && resource?.value?.hvac_equipment_capabilities?.hasHotWaterTemperature === true) {
          // Set hotwater boiler temperature
          setUpdateTrait('hot_water_settings', 'type.nestlabs.com/nest.trait.hvac.HotWaterSettingsTrait');
          updateElement.state.value.temperature = {
            ...(updateElement.state.value.temperature ?? {}),
            value: Number(value),
          };
          updateElement.stateMask.paths.push('temperature.value');
        }
        break;

      case 'bolt_lock':
        if (typeof value === 'boolean') {
          // Bolt motion is an explicit command with actor metadata; automatic relock
          // below changes a persistent setting instead of moving the bolt now.
          setCommandTrait('bolt_lock', 'type.nestlabs.com/weave.trait.security.BoltLockTrait.BoltLockChangeRequest', {
            state: value === true ? 'BOLT_STATE_EXTENDED' : 'BOLT_STATE_RETRACTED',
            boltLockActor: {
              method: 'BOLT_LOCK_ACTOR_METHOD_REMOTE_USER_EXPLICIT',
              originator: { resourceId },
              agent: null,
            },
          });
        }
        break;

      case 'auto_relock_duration':
        if (isNumeric(value, { type: 'integer', min: 0 }) === true) {
          // Set lock auto-relock duration
          setUpdateTrait('bolt_lock_settings', 'type.nestlabs.com/weave.trait.security.BoltLockSettingsTrait');
          updateElement.state.value.autoRelockDuration = {
            ...(updateElement.state.value.autoRelockDuration ?? {}),
            seconds: Number(value),
          };
          updateElement.stateMask.paths.push('auto_relock_duration.seconds');
        }
        break;

      case 'vacation_mode':
        if (typeof value === 'boolean' && (resource?.value?.device_info?.pairerId?.resourceId ?? '') !== '') {
          // Vacation mode is a structure command. Target the device's paired
          // structure while retaining the requesting device in the command payload.
          setCommandTrait(
            'structure_mode',
            'type.nestlabs.com/nest.trait.occupancy.StructureModeTrait.StructureModeChangeRequest',
            {
              structureMode: value === true ? 'STRUCTURE_MODE_VACATION' : 'STRUCTURE_MODE_HOME',
              reason: 'STRUCTURE_MODE_REASON_EXPLICIT_INTENT',
              userId: {
                resourceId,
              },
            },
            resource.value.device_info.pairerId.resourceId,
          );
        }
        break;

      case 'dehumidifier_enabled':
      case 'target_humidity_dehumidifier':
      case 'humidifier_enabled':
      case 'target_humidity_humidifier': {
        let dehumidifier = key.includes('dehumidifier');
        let enabled = key.startsWith('target_humidity_') === false;
        let capabilities = resource?.value?.hvac_equipment_capabilities;
        if (
          (enabled === true ? typeof value === 'boolean' : isNumeric(value, { min: 0, max: 100 }) === true) &&
          (dehumidifier === true ? capabilities?.hasDehumidifier === true : capabilities?.hasHumidifier === true)
        ) {
          // Select the same target as the mapper. Mask only the changed member so
          // enable, percentage and unrelated settings remain independent.
          let settings = resource.value.humidity_control_settings;
          let field = dehumidifier === true ? 'dehumidifierTargetHumidity' : 'humidifierTargetHumidity';
          let path = dehumidifier === true ? 'dehumidifier_target_humidity.' : 'humidifier_target_humidity.';
          if (
            settings?.[field]?.value === undefined &&
            Number.isFinite(settings?.targetHumidity?.value) === true &&
            settings.targetHumidity.value >= 0 &&
            settings.targetHumidity.value <= 100 &&
            (dehumidifier === true ? capabilities.hasHumidifier !== true : capabilities.hasDehumidifier !== true)
          ) {
            field = 'targetHumidity';
            path = 'target_humidity.';
          }
          // A shared target cannot identify either side of dual-control equipment.
          if (
            field !== 'targetHumidity' &&
            settings?.[field]?.value === undefined &&
            settings?.targetHumidity?.value !== undefined &&
            capabilities.hasHumidifier === true &&
            capabilities.hasDehumidifier === true
          ) {
            break;
          }
          let member = enabled === true ? 'enabled' : 'value';
          setUpdateTrait('humidity_control_settings', 'type.nestlabs.com/nest.trait.hvac.HumidityControlSettingsTrait');
          updateElement.state.value[field] = {
            ...(updateElement.state.value[field] ?? {}),
            [member]: enabled === true ? value : Number(value),
          };
          updateElement.stateMask.paths.push(path + member);
        }
        break;
      }
    }

    return {
      update: updateElement.traitRequest.traitLabel !== '' && updateElement.state.type_url !== '' ? updateElement : undefined,
      command: commandElement.resourceCommands.length > 0 ? commandElement : undefined,
    };
  }

  // Returns the query value directly: camera_snapshot -> Buffer/undefined,
  // camera_events -> array. location_weather -> forecast fields from this client's Nest REST query.
  // Invalid input/account/resource rejects; an unknown key on an available resource returns undefined.
  async get(resourceId, key, values = {}) {
    let account = this.#options.session?.account;

    // Validate the public request before any resource lookup or network work.
    if (
      typeof resourceId !== 'string' ||
      resourceId.trim() === '' ||
      typeof key !== 'string' ||
      key.trim() === '' ||
      typeof values !== 'object' ||
      values === null ||
      Array.isArray(values) === true ||
      account?.authorised !== true
    ) {
      throw new Error('GET requires valid query parameters and an authorised account');
    }

    let resource = this.resources.get(resourceId);

    if ((typeof resource !== 'object' || resource === null) && (key !== 'location_weather' || typeof values.location !== 'object')) {
      throw new Error('GET requires an available resource');
    }

    let result = Object.hasOwn(resource?.value ?? {}, key) === true ? structuredClone(resource.value[key]) : undefined;

    // Camera queries require a committed resource and its account's live transport.
    let cameraAvailable =
      typeof resource?.value === 'object' &&
      resource.value !== null &&
      resourceId.startsWith('DEVICE_') === true &&
      this.#observation?.transport !== undefined;

    if (key === 'camera_ids' && cameraAvailable === true) {
      let type = resource.value.device_info?.typeName;
      if ([...PROTOBUF_RESOURCES.CAMERA, ...PROTOBUF_RESOURCES.DOORBELL, ...PROTOBUF_RESOURCES.FLOODLIGHT].includes(type) === true) {
        // The lookup may outlive an Observe reconnect or device removal/replacement.
        // Return its IDs only while this subscription still owns the same camera.
        let observation = this.#observation;
        let serial = resource.value.device_identity?.serialNumber;
        let ids = await this.#options.cameraIds?.(resourceId);
        let current = this.resources.get(resourceId)?.value;
        return observation === this.#observation &&
          account.authorised === true &&
          current?.device_info?.typeName === type &&
          current?.device_identity?.serialNumber === serial
          ? ids
          : undefined;
      }
    }

    if (key === 'camera_snapshot') {
      let type = resource?.value?.device_info?.typeName;

      if (
        cameraAvailable === true &&
        (account.referer ?? '') !== '' &&
        (account.token ?? '') !== '' &&
        (PROTOBUF_RESOURCES.CAMERA.includes(type) === true ||
          PROTOBUF_RESOURCES.DOORBELL.includes(type) === true ||
          PROTOBUF_RESOURCES.FLOODLIGHT.includes(type) === true)
      ) {
        // The overall deadline also retires the waiter and aborts any HTTP image fetch.
        let controller = new AbortController();
        let timer = undefined;

        try {
          result = await Promise.race([
            this.#getCameraSnapshot(resourceId, controller.signal),
            new Promise((_, reject) => {
              timer = setTimeout(() => {
                let error = new Error('Snapshot request timeout');
                controller.abort(error);
                reject(error);
              }, SNAPSHOT_TIMEOUT);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
    } else if (key === 'camera_events') {
      result = [];
      if (cameraAvailable === true) {
        result = await this.#getCameraEvents(resourceId);
      }
    }

    if (key === 'location_weather') {
      // Weather remains an HTTP forecast query; device state and commands use Observe.
      let location = values.location ??
        resource?.value?.weather ?? {
        postal_code: resource?.value?.structure_location?.postalCode?.value,
        country_code: resource?.value?.structure_location?.countryCode?.value,
      };
      result = await this.#getWeather(resourceId, location?.postal_code, location?.country_code);
    }

    return result;
  }

  async #getWeather(resourceId, postal_code, country_code) {
    let account = this.#options.session?.account;

    if (
      account.authorised !== true ||
      (account.referer ?? '') === '' ||
      (account.token ?? '') === '' ||
      (account.restAPIHost ?? '') === '' ||
      (postal_code?.trim?.() ?? '') === '' ||
      (country_code?.trim?.() ?? '') === ''
    ) {
      // Skip the query when the required account, credentials or request details are unavailable.
      return;
    }

    try {
      let response = await fetchWrapper(
        fetchWrapper.GET,
        new URL('/api/0.1/weather/forecast/' + postal_code + ',' + country_code, 'https://' + account.restAPIHost).href,
        {
          headers: {
            Referer: 'https://' + account.referer,
            Origin: 'https://' + account.referer,
            Authorization: 'Basic ' + account.token,
            'User-Agent': NEST_USER_AGENT,
            'Sec-Fetch-Mode': 'cors',
            'Sec-Fetch-Site': 'same-origin',
          },
          retry: 3,
          timeout: 4000,
        },
      );

      let data = await response.json();

      // If returned JSON has an error defined, throw it
      if (data?.error !== undefined) {
        throw new Error(data.error);
      }

      // Ensure we have valid data
      if (
        data?.now?.current_temperature === undefined ||
        data?.now?.current_humidity === undefined ||
        data?.now?.conditions === undefined ||
        data?.now?.wind_direction === undefined ||
        data?.now?.current_wind === undefined ||
        data?.now?.sunrise === undefined ||
        data?.now?.sunset === undefined ||
        data?.forecast?.daily?.[0]?.conditions === undefined
      ) {
        throw new Error('Missing or invalid weather data');
      }

      let weather = {
        // Retain the query location for subsequent weather refreshes.
        postal_code: postal_code,
        country_code: country_code,

        // Return weather fields in the shared plugin format.
        current_temperature: adjustTemperature(data.now.current_temperature, 'C', 'C', false),
        current_humidity: data.now.current_humidity,
        condition: data.now.conditions,
        wind_direction: data.now.wind_direction,
        wind_speed: data.now.current_wind,
        sunrise: data.now.sunrise,
        sunset: data.now.sunset,
        station: data.display_city,
        forecast: data.forecast.daily[0].conditions,
      };

      return weather;
    } catch (error) {
      // Log unexpected errors (excluding timeouts) for debugging
      this.#options.log?.debug?.(
        'Weather query failed to retrieve details for device uuid "%s". Error was "%s"',
        resourceId,
        typeof error?.message === 'string' ? error.message : String(error),
      );

      return; // Return undefined if error occurs getting weather data
    }
  }

  // Upload and Observe share a cutoff that reserves download time; retries reuse it.
  async #getCameraSnapshot(resourceId, signal, refreshUntil = Date.now() + SNAPSHOT_TIMEOUT - SNAPSHOT_FETCH_TIMEOUT, retryUpload = true) {
    signal.throwIfAborted();
    let account = this.#options.session?.account;

    let snapshot = undefined;

    // Record the protobuf upload_live_image state before asking for a new snapshot
    // so we can fall back to the previously available image URL if no newer data arrives
    let beforeRequestUploadLiveImage = structuredClone(this.resources.get(resourceId)?.value?.upload_live_image ?? {});
    let beforeRequestUrl = beforeRequestUploadLiveImage?.liveImageUrl ?? '';

    // Each request keeps the image it accepts, even if later Observe updates change the cache.
    let acceptedImage = undefined;

    // Key by request callback so overlapping snapshots remain independent.
    let { promise: waitForSnapshotUpdate, resolve: resolveSnapshotUpdate } = Promise.withResolvers();
    let waiter = (image = undefined) => {
      // Transport cleanup supplies no image; release the wait without treating
      // cleanup as a new capture. Overlapping requests retain separate callbacks.
      if (image !== undefined) {
        let before = beforeRequestUploadLiveImage.timestamp;
        let current = image.timestamp;

        // Prefer capture time, including nanoseconds, over URL changes: Google
        // can reuse a URL for a new image or replay a URL with an old timestamp.
        // Protobuf JSON represents int64 seconds as strings. Validate both parts
        // before numeric comparison; absent nanos means zero, as in Timestamp.
        let hasCaptureTimes =
          isNumeric(before?.seconds, { type: 'integer' }) === true &&
          isNumeric(current?.seconds, { type: 'integer' }) === true &&
          isNumeric(before?.nanos ?? 0, { type: 'integer', min: 0, max: 999999999 }) === true &&
          isNumeric(current?.nanos ?? 0, { type: 'integer', min: 0, max: 999999999 }) === true;
        let newer =
          hasCaptureTimes === true
            ? Number(current.seconds) > Number(before.seconds) ||
              (Number(current.seconds) === Number(before.seconds) && Number(current.nanos ?? 0) > Number(before.nanos ?? 0))
            : image.liveImageUrl !== beforeRequestUrl;
        if ((image.liveImageUrl ?? '') === '' || newer !== true) {
          return false;
        }
      }

      resolveSnapshotUpdate(image);

      return true;
    };
    this.#snapshotWaiters.set(waiter, resourceId);
    let waitTimer = undefined;
    let cancelWait = () => {
      this.#snapshotWaiters.delete(waiter);
      resolveSnapshotUpdate();
    };
    signal.addEventListener('abort', cancelWait, { once: true });

    // Register the waiter before sending the command: Observe may deliver the
    // image while SendCommand is still awaiting its completion response.
    try {
      let grpcResult = await this.#observation?.transport.command(
        'nestlabs.gateway.v1.',
        'ResourceApi',
        'SendCommand',
        {
          resourceRequest: {
            resourceId,
            requestId: crypto.randomUUID(),
          },
          resourceCommands: [
            {
              traitLabel: 'upload_live_image',
              command: {
                type_url: 'type.nestlabs.com/nest.trait.product.camera.UploadLiveImageTrait.UploadLiveImageRequest',
                value: {},
              },
            },
          ],
        },
        { timeout: Math.max(1, refreshUntil - Date.now()) },
      );

      // A caller may already have timed out while this command was in flight.
      // Discard its late reply instead of starting fresh work for a retired request.
      signal.throwIfAborted();

      let commandResponse = Array.isArray(grpcResult?.data) === true ? grpcResult.data[0] : undefined;

      // Wait for an Observe image update only when the snapshot command succeeds.
      if (
        commandResponse?.traitOperations?.[0]?.progress === 'COMPLETE' &&
        commandResponse?.traitOperations?.[0]?.event?.event?.status === 'STATUS_SUCCESSFUL'
      ) {
        // Wait briefly for observe processing to deliver updated upload_live_image data for this device.
        // If no update arrives in time, we'll fall back to whatever URL was already available.
        acceptedImage = await Promise.race([
          waitForSnapshotUpdate,
          new Promise((resolve) => {
            waitTimer = setTimeout(resolve, Math.max(0, Math.min(SNAPSHOT_WAIT_TIMEOUT, refreshUntil - Date.now())));
          }),
        ]);
      }
    } finally {
      // Remove only this request, including when the refresh command fails.
      this.#snapshotWaiters.delete(waiter);
      clearTimeout(waitTimer);
      signal.removeEventListener('abort', cancelWait);
    }

    signal.throwIfAborted();

    // Prefer this request's accepted image. An Observe wait timeout or transport
    // cleanup can use the latest committed URL; the overall abort above stops
    // all further work once the caller's snapshot deadline has expired.
    let latestUrl = (acceptedImage ?? this.resources.get(resourceId)?.value?.upload_live_image)?.liveImageUrl ?? '';

    // Use the pre-request URL when the committed image state has no usable URL.
    if (latestUrl === '') {
      latestUrl = beforeRequestUrl;
    }

    if ((latestUrl ?? '') !== '') {
      // The request's overall deadline also cancels this image fetch.
      try {
        let url = typeof latestUrl === 'string' ? URL.parse(latestUrl) : null;
        let legacy = /^nexusapi-[a-z0-9-]+\.camera\.home\.(?:ft\.)?nest\.com$/.test(url?.hostname ?? '') === true;
        let media = url?.hostname === 'nest-camera-media.googleapis.com';
        let target =
          legacy === true
            ? /^\/resources\/([^/]+)\/live_image$/.exec(url?.pathname ?? '')
            : /^\/download\/thumbnails\/(?:[A-Za-z0-9_-]+\/)+devices\/([^/]+)(?:\/id\/[^/]+)?$/.exec(url?.pathname ?? '');

        // The protobuf device ID is embedded in its image path. Bind downloads to
        // this camera before attaching credentials, including cached fallback URLs.
        if (
          url === null ||
          url.protocol !== 'https:' ||
          url.username !== '' ||
          url.password !== '' ||
          url.port !== '' ||
          url.hash !== '' ||
          (legacy !== true && media !== true) ||
          target === null ||
          target[1] !== resourceId
        ) {
          throw new Error('Untrusted snapshot image reference');
        }

        let response = await fetchWrapper(fetchWrapper.GET, url.href, {
          headers: {
            Referer: 'https://' + account.referer,
            Origin: 'https://' + account.referer,
            Authorization: 'Basic ' + account.token,
            'User-Agent': NEST_USER_AGENT,
            'Sec-Fetch-Mode': 'cors',
            'Sec-Fetch-Site': 'same-origin',
          },
          redirect: 'error',
          retry: 2,
          timeout: SNAPSHOT_FETCH_TIMEOUT,
          maxResponseBytes: SNAPSHOT_MAX_BYTES,
          signal,
        });
        // Apply the same image-byte limit as HomeGraph before buffering the body.
        if (Number(response.headers.get('content-length')) > SNAPSHOT_MAX_BYTES) {
          await response.body?.cancel();
          throw new Error('Snapshot exceeds image size limit');
        }

        // fetchWrapper bounds actual streamed bytes, including replies without Content-Length.
        let image = Buffer.from(await response.arrayBuffer());

        if (image.length > 0) {
          snapshot = image;
        } else {
          this.#options.log?.debug?.('Snapshot fetch returned empty image for device uuid "%s"', resourceId);
        }
      } catch (error) {
        // A replaced live-image URL can answer HTTP 400. Request one new upload
        // through the existing freshness flow, sharing the original deadline.
        if (
          error?.code !== 'ERR_RESPONSE_TOO_LARGE' &&
          error?.status === 400 &&
          retryUpload === true &&
          signal.aborted === false &&
          Date.now() < refreshUntil
        ) {
          return await this.#getCameraSnapshot(resourceId, signal, refreshUntil, false);
        }

        // Never log HTTP error text: it can include the signed image URL. Keep
        // unexpected failures visible by HTTP status, while suppressing cancellation/timeouts.
        let status = error?.status;
        let code = error?.code ?? error?.cause?.code;
        if (
          signal.aborted !== true &&
          ['AbortError', 'TimeoutError'].includes(error?.name) !== true &&
          ['ABORT_ERR', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT'].includes(code) !== true
        ) {
          let diagnostic =
            code === 'ERR_RESPONSE_TOO_LARGE'
              ? 'Snapshot exceeds image size limit'
              : ['Untrusted snapshot image reference', 'Snapshot exceeds image size limit'].includes(error?.message) === true
                  ? error.message
                  : 'Snapshot request failed';
          this.#options.log?.debug?.(
            'Snapshot fetch failed for device uuid "%s": %s (HTTP status=%s)',
            resourceId,
            diagnostic,
            Number.isInteger(status) === true && status >= 100 && status <= 599 ? status : 'unavailable',
          );
        }
      }

      if (snapshot !== undefined) {
        return snapshot;
      }
    }

    if ((latestUrl ?? '') === '') {
      this.#options.log?.debug?.('Google API did not provide a usable snapshot URL for device uuid "%s"', resourceId);
    }

    return;
  }

  async #getCameraEvents(resourceId) {
    // Share only in-flight work for the same device and ownership. Observe may
    // replace ordinary trait records while a read is pending, so compare physical
    // identity and home instead of requiring the record object to stay unchanged.
    let observation = this.#observation;
    let account = this.#options.session.account;
    let reads = (observation.cameraEvents ??= new Map());
    let read = reads.get(resourceId);
    if (read === undefined || read.isCurrent() !== true) {
      if (read !== undefined) {
        read.retired = true;
      }
      let resource = this.resources.get(resourceId);
      let token = account.token;
      let serialNumber = resource.value.device_identity?.serialNumber;
      let typeName = resource.value.device_info?.typeName;
      let home = resource.value.device_info?.pairerId?.resourceId;
      let pending = { retired: false, promise: undefined, isCurrent: undefined };
      pending.isCurrent = () => {
        let current = this.resources.get(resourceId);
        return (
          pending.retired === false &&
          this.#observation === observation &&
          this.#options.session.account === account &&
          account.authorised === true &&
          account.token === token &&
          current !== undefined &&
          current.value.device_identity?.serialNumber === serialNumber &&
          current.value.device_info?.typeName === typeName &&
          current.value.device_info?.pairerId?.resourceId === home
        );
      };
      reads.set(resourceId, pending);
      read = pending;
      // Keep both bounds and their seconds/nanoseconds components on one clock
      // sample, including when a query starts at a seconds rollover.
      let queryEnd = Date.now();
      let queryStart = queryEnd - 15000;
      pending.promise = observation.transport
        .command(
          'nestlabs.gateway.v1.',
          'ResourceApi',
          'SendCommand',
          {
            resourceRequest: {
              resourceId,
              requestId: crypto.randomUUID(),
            },
            resourceCommands: [
              {
                traitLabel: 'camera_observation_history',
                command: {
                  type_url: 'type.nestlabs.com/nest.trait.history.CameraObservationHistoryTrait.CameraObservationHistoryRequest',
                  value: {
                    // We want camera history from up to 15 seconds ago until now
                    queryStartTime: {
                      seconds: Math.floor(queryStart / 1000),
                      nanos: (queryStart % 1000) * 1e6,
                    },
                    queryEndTime: {
                      seconds: Math.floor(queryEnd / 1000),
                      nanos: (queryEnd % 1000) * 1e6,
                    },
                  },
                },
              },
            ],
          },
          { timeout: 4000 },
        )
        .finally(() => {
          // Only the owner may clear this slot; an old completion must not remove
          // a replacement read. Completed results are not cached between polls.
          if (reads.get(resourceId) === pending) {
            reads.delete(resourceId);
          }
        });
    }

    let grpcResult = undefined;
    try {
      grpcResult = await read.promise;
    } catch (error) {
      if (read.isCurrent() !== true) {
        return [];
      }
      throw error;
    }
    if (read.isCurrent() !== true) {
      return [];
    }

    let commandResponse = Array.isArray(grpcResult?.data) === true ? grpcResult.data[0] : undefined;

    // Camera history queries can legitimately time out when Google has no recent
    // event data ready. Treat that as no events rather than logging duplicate noise.
    if (grpcResult?.status === 4 || grpcResult?.code === 'REQUEST_TIMEOUT') {
      return [];
    }

    // Only continue if gRPC reports the camera history request completed successfully
    if (commandResponse?.traitOperations?.[0]?.progress === 'COMPLETE') {
      let milliseconds = (timestamp) => {
        // Proto3 omits zero nanos. Missing/invalid seconds cannot identify an
        // episode; never substitute its advancing end as a new motion start.
        return isNumeric(timestamp?.seconds, { type: 'integer', min: 0, max: 253402300799 }) === true &&
          isNumeric(timestamp?.nanos ?? 0, { type: 'integer', min: 0, max: 999999999 }) === true
          ? Number(timestamp.seconds) * 1000 + Number(timestamp.nanos ?? 0) / 1e6
          : undefined;
      };
      let events =
        Array.isArray(commandResponse?.traitOperations?.[0]?.event?.event?.sessions) === true
          ? commandResponse.traitOperations[0].event.event.sessions
              // Session bounds include media padding; motion keeps each track's own times.
              .flatMap((session) => (Array.isArray(session?.eventTracks) === true ? session.eventTracks : []))
              .map((event) => {
                let start = milliseconds(event.startTime);
                if (start === undefined || start <= 0) {
                  return;
                }
                return {
                  playback_time: start,
                  start_time: start,
                  // Ongoing events may not have an end yet. Keep the stable start
                  // and let later history responses advance the same episode.
                  end_time: Math.max(start, milliseconds(event.endTime) ?? start),
                  id: event.trackId,
                  zone_ids:
                    Array.isArray(event.zones) === true
                      ? event.zones.flatMap((zone) =>
                          isNumeric(zone?.zoneId, { type: 'integer', min: 0, max: Number.MAX_SAFE_INTEGER }) === true
                            ? [Number(zone.zoneId)]
                            : [],
                        )
                      : [],
                  types:
                    Array.isArray(event.eventType) === true
                      ? event.eventType
                          .map((type) => {
                            if (typeof type !== 'string' || type.startsWith('EVENT_TYPE_') !== true) {
                              return '';
                            }
                            let name = type.slice(11);
                            return CAMERA_HISTORY_EVENT_NAMES[name] ?? name.toLowerCase().replaceAll('_', '-');
                          })
                          .filter(Boolean)
                      : [],
                };
              })
              .filter((event) => event !== undefined)
              .sort((a, b) => b.start_time - a.start_time)
          : [];

      return events; // Return events from Google API
    } else {
      this.#options.log?.debug?.('Google API had error retrieving camera/doorbell activity notifications for device "%s"', resourceId);

      return [];
    }
  }
}
