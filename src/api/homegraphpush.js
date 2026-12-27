// Google Home push receiver
// Part of homebridge-nest-accfactory
//
// Registers an account's Android/Firebase receiver, connects to Google's MCS
// (Mobile Connection Server), and maintains its Foyer device subscription.
// Delivers device state and refresh notifications to the owning API client.
//
// Owns receiver credentials, the TLS socket, queued delivery and recovery timers.
// AccountSession owns OAuth; HomeGraphAPI owns the gRPC transport and device cache.
//
// Code version 2026.12.23
// Mark Hulskamp

// Define node.js modules
import { setTimeout, clearTimeout } from 'node:timers';
import { setTimeout as delay } from 'node:timers/promises';
import { Buffer } from 'node:buffer';
import tls from 'node:tls';
import path from 'node:path';
import crypto from 'node:crypto';

// Define external modules
import protobuf from 'protobufjs';

// Define our modules
import { fetchWrapper } from '../fetchWrapper.js';
import { getProtoRoot } from '../protobuf.js';

// Define constants
import { __dirname, GOOGLE_HOME_FOYER_PREFIX, GOOGLE_HOME_APP_VERSION, GOOGLE_HOME_APP_VERSION_CODE } from '../consts.js';

// Upstream MCS schema: https://github.com/chromium/chromium/blob/main/google_apis/gcm/protocol/mcs.proto
const mcs = getProtoRoot(path.join(__dirname, 'protobuf/googlehome/mcs.proto'));
const foyer = getProtoRoot(path.join(__dirname, 'protobuf/googlehome/foyer.proto'));

// Google Home application identity shared by Firebase, GCM and MCS.
// These public client identifiers are separate from private receiver credentials.
const APP = 'com.google.android.apps.chromecast.app';
const APP_ID = '1:498579633514:android:c533a2ef520ccec9';
const SENDER = APP_ID.split(':')[1];
const CERT = '24BB24C05E47E0AEFA68A58A766179D9B613A600';
const INSTALL = 'https://firebaseinstallations.googleapis.com/v1/projects/google.com:api-project-' + SENDER + '/installations';
// One Android client profile across check-in, Firebase, GCM and notification binding.
// App version and build number match the Foyer client profile. The tested
// Android/SDK profile and Pixel build describe our receiver, not the host.
const CLIENT = {
  model: 'Pixel 9',
  device: 'tokay',
  manufacturer: 'Google',
  androidVersion: '16',
  sdk: 36,
  build: 'BP2A.250705.008',
  fingerprint: 'google/tokay/tokay:16/BP2A.250705.008/13578956:user/release-keys',
  appVersion: GOOGLE_HOME_APP_VERSION,
  appVersionCode: GOOGLE_HOME_APP_VERSION_CODE,
  targetSdk: 36,
  cronet: '155.0.8059.16',
  installations: '19.1.1_1p',
  messaging: '25.1.2_1p',
  gmsVersion: '260931035',
  notificationsBuild: '990531132',
};
const USER_AGENT =
  APP +
  '/' +
  CLIENT.appVersionCode +
  ' (Linux; U; Android ' +
  CLIENT.androidVersion +
  '; en_US; ' +
  CLIENT.model +
  '; Build/' +
  CLIENT.build +
  '; Cronet/' +
  CLIENT.cronet +
  ')';
const HEADERS = {
  'x-goog-api-key': 'AIzaSyD4Ok1UA0HHmyKCm5s_cQhWD7ZHZwnhorc',
  'X-Android-Package': APP,
  'X-Android-Cert': CERT,
  'User-Agent': USER_AGENT,
};
// Registration messages are separate from the Foyer device-state payloads.
const schema = getProtoRoot(path.join(__dirname, 'protobuf/googlehome/push.proto'));
const CHECKIN = schema.lookupType('homebridge.nest.push.CheckinRequest');
const TARGET = schema.lookupType('homebridge.nest.push.StoreTargetRequest');

// Enrollment replies are small; apply one bounded HTTP policy to every stage.
const REGISTRATION_OPTIONS = { timeout: 15000, retry: 1, redirect: 'error', maxResponseBytes: 1024 * 1024 };

const PUSH_RETRY_INITIAL = 5000;
const PUSH_RETRY_MAX = 60000;
const PUSH_LOGIN_TIMEOUT = 20000;
const PUSH_RENEWAL_INTERVAL = 90000;
const PUSH_HEARTBEAT_INTERVAL = 150000;
const PUSH_HEARTBEAT_TIMEOUT = 30000;
const PUSH_MAX_FRAME_BYTES = 1024 * 1024;

export default class GoogleHomePush {
  #options = {}; // Account identity, registration, shared transport and change consumers.
  #connection = undefined; // Current MCS socket, subscription timers and pending state delivery.

  #enrollment = undefined; // Private enrollment retained across receiver replacements for this account.

  constructor(options = {}) {
    // An enrollment cache can be shared only by replacements for the same account.
    this.#options = options;
    if (options.enrollmentState !== undefined && options.enrollmentState.uuid !== options.uuid) {
      throw new Error('Push enrollment belongs to a different account');
    }
    this.#enrollment = options.enrollmentState?.state;
  }

  // Restore only bounded protocol fields, including partially completed enrollment.
  // Runtime UUIDs, account OAuth and any unrelated stored metadata are never imported.
  static restoreEnrollment(state) {
    try {
      let text = (value) => typeof value === 'string' && /^[^\s]{1,8192}$/.test(value) === true;
      if (
        state?.constructor !== Object ||
        JSON.stringify(state).length > 65536 ||
        typeof state.fid !== 'string' ||
        /^[A-Za-z0-9_-]{22}$/.test(state.fid ?? '') !== true ||
        (state.checkin !== undefined && GoogleHomePush.#validReceiverCredentials(state.checkin) !== true) ||
        (state.fis !== undefined &&
          (state.checkin === undefined ||
            text(state.fis?.refreshToken) !== true ||
            text(state.fis?.authToken?.token) !== true ||
            typeof state.fis?.authToken?.expiresIn !== 'string' ||
            /^[1-9][0-9]{0,5}s$/.test(state.fis.authToken.expiresIn) !== true ||
            Number.isFinite(state.fisExpires) !== true ||
            state.fisExpires <= 0)) ||
        (state.gcmToken !== undefined && (state.fis === undefined || text(state.gcmToken) !== true))
      ) {
        return;
      }
      return {
        fid: state.fid,
        ...(state.checkin === undefined
          ? {}
          : { checkin: { androidId: state.checkin.androidId, securityToken: state.checkin.securityToken } }),
        ...(state.fis === undefined
          ? {}
          : {
              fis: {
                refreshToken: state.fis.refreshToken,
                authToken: { token: state.fis.authToken.token, expiresIn: state.fis.authToken.expiresIn },
              },
              fisExpires: state.fisExpires,
            }),
        ...(state.gcmToken === undefined ? {} : { gcmToken: state.gcmToken }),
      };
    } catch {
      return;
    }
  }

  // Replace the requested device subscription and wait for MCS login and Foyer acceptance.
  async connect(deviceIds) {
    // A replacement subscription gets a new connection identity; callbacks from
    // the previous socket can no longer deliver state or schedule recovery.
    this.disconnect();

    // Check account ownership and bound the subscription before registration or network work.
    if (
      typeof this.#options.uuid !== 'string' ||
      this.#options.uuid.length === 0 ||
      Array.isArray(deviceIds) !== true ||
      deviceIds.length === 0 ||
      deviceIds.length > 500 ||
      deviceIds.some((id) => typeof id !== 'string' || id.length === 0 || id.length > 256) === true
    ) {
      throw new Error('Push requires an account and discovered device IDs');
    }

    // Keep cancellation, retries and pending delivery together for this connection.
    let connection = {
      ids: new Set(deviceIds),
      controller: new AbortController(),
      retryDelay: PUSH_RETRY_INITIAL,
      queue: [],
      delivering: false,
      refreshQueued: false,
    };
    this.#connection = connection;

    try {
      await this.#open(connection);
      // A socket can fail while subscription acceptance is still in flight.
      if (this.#connection !== connection) {
        throw new Error('Push startup superseded');
      }
    } catch {
      // A replaced startup must not disconnect the newer receiver.
      if (this.#connection === connection) {
        this.#failed(connection);
      }

      throw new Error('Google Home push connection failed');
    }
  }

  // Retire callbacks before destroying the socket; the account keeps its Foyer transport.
  disconnect() {
    // Retire ownership before closing: socket destruction can synchronously emit
    // close/error events, which must not schedule another connection.
    let connection = this.#connection;
    this.#connection = undefined;

    if (connection !== undefined) {
      this.#close(connection);
      this.#options.onStatus?.(false);
    }
  }

  #close(connection) {
    // Cancel registration and every timer owned by this connection.
    connection.controller.abort();
    clearTimeout(connection.renewal);
    clearTimeout(connection.retry);
    clearTimeout(connection.heartbeat);
    clearTimeout(connection.deadline);

    // Release a connect() still waiting for login, then discard queued state.
    connection.reject?.(new Error('Push connection stopped'));
    connection.reject = undefined;
    connection.socket?.destroy();
    connection.queue.length = 0;
    connection.refreshQueued = false;
  }

  // Allocate a new connection for each retry so old socket events and registration
  // replies cannot stop its replacement or deliver stale state.
  #failed(connection) {
    // Socket events, subscription failures and consumer rejection converge here.
    // Only the active connection may replace itself or own the next retry.
    if (this.#connection !== connection) {
      return;
    }

    // Startup and established failures share the same receiver-owned backoff.
    this.#options.onStatus?.(false);

    // Retire the old connection before socket destruction can emit close/error events.
    let next = {
      ids: connection.ids,
      controller: new AbortController(),
      retryDelay: Math.min(connection.retryDelay * 2, PUSH_RETRY_MAX),
      queue: [],
      delivering: false,
      refreshQueued: false,
    };
    this.#connection = next;
    this.#close(connection);

    this.#options.log?.debug?.(
      connection.ready === true ? 'Google Home push disconnected; reconnecting' : 'Google Home push startup failed; retrying',
    );
    next.retry = setTimeout(() => {
      this.#open(next).catch(() => this.#failed(next));
    }, connection.retryDelay);
  }

  // Bind this receiver to the current account before opening its MCS connection.
  async #open(connection) {
    // The same guard covers enrollment, TLS login and subscription acceptance.
    let isCurrent = () => this.#connection === connection;

    // Registration and socket startup share the same cancellation signal.
    let credentials =
      typeof this.#options.register === 'function'
        ? await this.#options.register(connection.controller.signal)
        : await this.register(connection.controller.signal);
    if (isCurrent() !== true) {
      throw new Error('Push registration superseded');
    }

    // These decimal strings are uint64 credentials. Converting through Number
    // would corrupt values beyond Number.MAX_SAFE_INTEGER.
    if (credentials?.uuid !== this.#options.uuid || GoogleHomePush.#validReceiverCredentials(credentials) !== true) {
      throw new Error('Push registration does not belong to this account');
    }

    await new Promise((resolve, reject) => {
      // Login must finish within the deadline; TLS connection alone is not MCS acceptance.
      connection.reject = reject;
      connection.buffer = Buffer.alloc(0);
      connection.version = false;
      connection.stream = 0;
      connection.deadline = setTimeout(() => this.#failed(connection), PUSH_LOGIN_TIMEOUT);

      // Send receiver credentials only after the server's TLS certificate is verified.
      let socket = tls.connect({ host: 'mtalk.google.com', port: 5228, servername: 'mtalk.google.com', rejectUnauthorized: true });
      connection.socket = socket;
      socket.setKeepAlive(true);

      socket.once('secureConnect', () => {
        if (isCurrent() === true) {
          this.#send(
            connection,
            2,
            'LoginRequest',
            {
              id: 'ios-4.3.0',
              domain: 'mcs.android.com',
              user: credentials.androidId,
              resource: credentials.androidId,
              authToken: credentials.securityToken,
              deviceId: 'android-' + BigInt(credentials.androidId).toString(16),
              lastRmqId: 1,
              setting: [{ name: 'new_vc', value: '1' }],
              useRmq2: true,
              accountId: 1000000,
              authService: 2,
              networkType: 1,
            },
            true,
          );
        }
      });

      // All socket failures use the same cleanup and recovery path.
      socket.on('error', () => this.#failed(connection));
      socket.on('close', () => this.#failed(connection));
      socket.on('data', (chunk) => {
        if (isCurrent() !== true) {
          return;
        }

        try {
          this.#receive(connection, chunk, resolve);
        } catch {
          this.#failed(connection);
        }
      });
    });

    if (isCurrent() !== true) {
      return;
    }
    await this.#subscribe(connection);

    // Reconcile state that may have changed while this receiver was disconnected.
    if (isCurrent() === true) {
      await this.#options.onRefresh?.(isCurrent);
    }
  }

  // Reuse the account-authenticated Foyer transport; no separate gRPC client is needed.
  async #subscribe(connection) {
    // Subscribe only the IDs discovered for this account. This existing Foyer
    // transport supplies OAuth; the MCS socket uses separate receiver credentials.
    let response = await this.#options.transport.command(
      GOOGLE_HOME_FOYER_PREFIX,
      'UsersService',
      'AppSubscriptionUpdate',
      {
        subscriptionEntities: {
          smartPollingInterval: { seconds: 30, nanos: 0 },
          deviceWithTraitsArray: [...connection.ids].map((hgsDeviceId) => ({ hgsDeviceId })),
        },
        ttl: { seconds: 120, nanos: 0 },
      },
      { retry: 0 },
    );
    // The RPC may finish after disconnect() or a replacement connection.
    if (this.#connection !== connection) {
      return;
    }

    if (response?.status !== 0) {
      throw new Error('Push subscription failed');
    }

    // Subscription replies can contain initial states as well as starting push delivery.
    for (let value of response.data ?? []) {
      for (let state of value.initialDeviceStatesArray ?? []) {
        this.#deliver(connection, state);
      }
    }
    // Foyer acceptance, rather than TLS login alone, restores normal backoff
    // and tells the API that it can reduce fallback polling.
    connection.retryDelay = PUSH_RETRY_INITIAL;
    connection.ready = true;
    this.#options.onStatus?.(true);

    // Renew only after the previous RPC finishes; the 120-second TTL bounds a
    // stopped receiver's server subscription without releasing the shared client.
    connection.renewal = setTimeout(() => {
      this.#subscribe(connection).catch(() => this.#failed(connection));
    }, PUSH_RENEWAL_INTERVAL);
  }

  #send(connection, tag, name, value, version = false) {
    // Late acknowledgements and heartbeats must not write to a replacement socket.
    if (this.#connection !== connection) {
      return;
    }

    try {
      // A slow or blocked socket must not accumulate an unbounded acknowledgement queue.
      if (connection.socket.writableLength > PUSH_MAX_FRAME_BYTES) {
        throw new Error('Push output buffer limit exceeded');
      }

      // Only the login frame includes the protocol version before its message tag.
      let type = mcs.lookupType('mcs_proto.' + name);
      connection.socket.write(
        Buffer.concat([Buffer.from(version === true ? [40, tag] : [tag]), type.encodeDelimited(type.fromObject(value)).finish()]),
      );
    } catch {
      this.#failed(connection);
    }
  }

  // MCS starts with a version byte, followed by tag/varint-length/payload frames.
  // Retain incomplete frames until more bytes arrive, within the receive-buffer limit.
  #receive(connection, chunk, resolve) {
    // Bound retained bytes before combining fragments from consecutive TCP reads.
    if (connection.buffer.length + chunk.length > 2 * PUSH_MAX_FRAME_BYTES) {
      throw new Error('Push buffer limit exceeded');
    }

    // Only incomplete frames need copying into a combined buffer.
    let buffer = connection.buffer.length === 0 ? chunk : Buffer.concat([connection.buffer, chunk]);
    let offset = 0;
    // The server sends the version once per socket, before its first frame tag.
    if (connection.version === false && buffer.length > 0) {
      if (buffer[0] < 38 || buffer[0] > 41) {
        throw new Error('Unsupported MCS version');
      }
      connection.version = true;
      offset = 1;
    }

    // A TCP chunk may contain several frames or only part of a length/payload.
    while (offset + 2 <= buffer.length && this.#connection === connection) {
      let cursor = offset + 1;
      let size = 0;
      let shift = 0;
      let complete = false;

      // Protobuf lengths use a variable-width integer, limited here to five bytes.
      while (cursor < buffer.length && shift < 35) {
        let byte = buffer[cursor++];
        size += (byte & 127) * 2 ** shift;
        if ((byte & 128) === 0) {
          complete = true;
          break;
        }
        shift += 7;
      }

      if (size > PUSH_MAX_FRAME_BYTES || shift >= 35) {
        throw new Error('Push frame limit exceeded');
      }
      if (complete !== true || cursor + size > buffer.length) {
        break;
      }

      let tag = buffer[offset];
      let body = buffer.subarray(cursor, cursor + size);
      connection.stream += 1;

      // MCS tags: login=3, heartbeat ping/ack=0/1, data=8, close/error=4/10.
      if (tag === 3) {
        // Login acknowledgement ends the startup deadline and starts liveness checks.
        let response = mcs.lookupType('mcs_proto.LoginResponse').decode(body);
        if (response.error !== null || connection.reject === undefined) {
          throw new Error('Push login rejected');
        }

        clearTimeout(connection.deadline);
        connection.reject = undefined;
        this.#heartbeat(connection);
        resolve();
      } else if (tag === 0) {
        // Answer server pings immediately; replies to our own pings clear their deadline.
        this.#send(connection, 1, 'HeartbeatAck', { lastStreamIdReceived: connection.stream });
      } else if (tag === 1) {
        clearTimeout(connection.deadline);
      } else if (tag === 8 && connection.reject === undefined) {
        let message = mcs.lookupType('mcs_proto.DataMessageStanza').decode(body);

        // Keep binary framing/acknowledgement separate from Foyer payload routing.
        this.#handleNotification(connection, message);

        // Stream acknowledgement confirms receipt; consumer acceptance is handled separately.
        this.#send(connection, 7, 'IqStanza', {
          type: 1,
          id: '',
          extension: { id: 13, data: Buffer.alloc(0) },
          lastStreamIdReceived: connection.stream,
          status: 0,
        });
      } else if (tag === 4 || tag === 10) {
        throw new Error('Push server closed connection');
      }
      offset = cursor + size;
    }

    // Preserve only bytes belonging to the next incomplete frame.
    connection.buffer = buffer.subarray(offset);
  }

  // Decode only this app's notifications. Optional diagnostics and unknown
  // event kinds must not alter normal delivery or MCS acknowledgements.
  #handleNotification(connection, message) {
    // Sender filtering precedes diagnostics as well as accessory-state ingestion.
    if (message.category !== APP || message.from !== SENDER) {
      return;
    }
    // Only the realtime payload feeds device state. Other payload kinds can be
    // identified by diagnostics, but their contents have no production mapping.
    let encoded = message.appData.find((entry) => entry.key === 'gcm_realtime_message_proto')?.value;
    let payload = typeof encoded === 'string' ? Buffer.from(encoded, 'base64') : undefined;

    // Inspection is opt-in and reports structure only. Never forward notification
    // bodies, unknown key names or device/account identifiers to this callback.
    if (typeof this.#options.onNotification === 'function') {
      try {
        let kinds = ['gcm_realtime_message_proto', 'gcm_notification_proto', 'casp', 'rawData', 'chm'];
        let summary = {
          payloadKinds: kinds.filter((kind) => message.appData.some((entry) => entry.key === kind)),
          unknownPayloadKeys: message.appData.filter((entry) => kinds.includes(entry.key) !== true).length,
          eventFields: [],
        };
        if (payload !== undefined) {
          let reader = protobuf.Reader.create(payload);
          let budget = 128;
          // Field 1 wraps the event. Inspect its field numbers without decoding
          // values; one shared budget bounds both outer and nested scans.
          while (reader.pos < reader.len && --budget >= 0) {
            let tag = reader.uint32();
            if (tag === 10) {
              let eventReader = protobuf.Reader.create(reader.bytes());
              while (eventReader.pos < eventReader.len && --budget >= 0) {
                let eventTag = eventReader.uint32();
                summary.eventFields.push(eventTag >>> 3);
                eventReader.skipType(eventTag & 7);
              }
            } else {
              reader.skipType(tag & 7);
            }
          }
        }
        // Do not await diagnostics on the receive path. Both synchronous throws
        // and rejected promises stay outside normal delivery/recovery handling.
        Promise.resolve(this.#options.onNotification(summary)).catch(() => {
          this.#options.log?.debug?.('Google Home push diagnostic consumer failed');
        });
      } catch {
        // Diagnostics must not affect acknowledgements or normal state delivery.
        this.#options.log?.debug?.('Google Home push diagnostic summary unavailable');
      }
    }
    if (payload === undefined) {
      return;
    }

    // Invalid protobuf propagates to the socket recovery boundary. An envelope
    // without a known event is harmless and still gets its MCS acknowledgement.
    let event = foyer.lookupType('google.internal.home.foyer.v1.RealtimeMessage').decode(payload).event;
    if (event === null || event === undefined) {
      return;
    }

    // Thermostat snapshots use a different schema from partial device traits.
    // Both enter the same ordered queue and subscription ownership check.
    let state =
      event.thermostatState !== null && event.thermostatState !== undefined
        ? { thermostatStatus: event.thermostatState.toJSON() }
        : (event.deviceState ?? event.deviceStateUpdatedEvent ?? undefined);
    if (state !== undefined) {
      this.#deliver(connection, state);
      return;
    }

    // Empty invalidation bodies are meaningful: test field presence, not content.
    // Unknown event kinds do not imply a device change or trigger broad refreshes.
    if (Object.hasOwn(event, 'refreshDeviceState') === true || Object.hasOwn(event, 'refreshHomeGraph') === true) {
      this.#deliver(connection);
    }
  }

  // An unanswered heartbeat retires a connection even when the TLS socket remains open.
  #heartbeat(connection) {
    // Schedule the next ping only for a live connection. Its acknowledgement
    // clears the deadline in #receive; silence enters the normal retry path.
    connection.heartbeat = setTimeout(() => {
      this.#send(connection, 0, 'HeartbeatPing', { lastStreamIdReceived: connection.stream });

      // Sending can fail and retire this connection; do not leave timers behind in that case.
      if (this.#connection === connection) {
        connection.deadline = setTimeout(() => this.#failed(connection), PUSH_HEARTBEAT_TIMEOUT);
        this.#heartbeat(connection);
      }
    }, PUSH_HEARTBEAT_INTERVAL);
  }

  // Bound delivery when an async consumer is slower than MCS. A failed consumer
  // reconnects and requests reconciliation rather than silently losing cache state.
  #deliver(connection, state = undefined) {
    // An accepted state reaches onData(state, isCurrent). An invalidation reaches
    // onRefresh(isCurrent); neither callback may commit after this guard expires.
    // Subscription IDs come from this account's discovery, never from incoming push data.
    if (state !== undefined && connection.ids.has(state.thermostatStatus?.deviceId ?? state.uuid?.value) !== true) {
      return;
    }

    // Invalidations carry no state: one queued marker covers any repeated burst.
    // Keep each real state payload so transient alarms and mode changes survive.
    if (state === undefined && connection.refreshQueued === true) {
      return;
    }
    if (connection.queue.length >= 64) {
      throw new Error('Push consumer queue limit exceeded');
    }

    // One consumer drains the queue in order; undefined represents a reconciliation request.
    connection.queue.push(state);
    if (state === undefined) {
      connection.refreshQueued = true;
    }
    if (connection.delivering === true) {
      return;
    }

    // Exactly one async consumer drains the queue. MCS acknowledgement remains
    // independent so a slow API consumer cannot block socket framing.
    connection.delivering = true;
    let isCurrent = () => this.#connection === connection;

    (async () => {
      while (isCurrent() === true && connection.queue.length > 0) {
        let value = connection.queue.shift();
        if (value === undefined) {
          // New invalidations may queue one follow-up while this callback waits.
          connection.refreshQueued = false;
          await this.#options.onRefresh?.(isCurrent);
        } else {
          // Refusal or rejection requires recovery so cloud state can be reconciled.
          if ((await this.#options.onData?.(value, isCurrent)) === false) {
            throw new Error('Push state was not accepted');
          }
        }
      }

      connection.delivering = false;
    })().catch(() => this.#failed(connection));
  }

  // Enroll once, reuse private receiver credentials, and rebind with the current OAuth token.
  async register(signal) {
    // Commit each enrollment stage only while its account token is still current.
    let account = this.#options.account;
    let token = account.oauth2;
    let current = () => {
      signal.throwIfAborted();
      if (account.authorised !== true || account.oauth2 !== token || typeof token !== 'string' || token === '') {
        throw new Error('Registration session retired');
      }
    };
    try {
      // Reuse completed enrollment stages across socket retries and OAuth renewal.
      // The UUID-bound holder retains state; the owning API may persist snapshots.
      current();
      if (this.#enrollment === undefined) {
        // Initialize private enrollment once; the account owner can retain it
        // across receiver replacements and optionally across restarts.
        let bytes = crypto.randomBytes(17);
        bytes[0] = 0x70 | (bytes[0] & 0x0f);
        this.#enrollment = { fid: bytes.toString('base64url').slice(0, 22) };
        if (this.#options.enrollmentState !== undefined) {
          this.#options.enrollmentState.state = this.#enrollment;
        }
        this.#options.onEnrollment?.(this.#enrollment);
      }
      let enrollment = this.#enrollment;
      // Establish the Android receiver before app installation setup. Firebase
      // provisioning supplies useful work between fresh check-in and register3.
      if (enrollment.checkin === undefined) {
        // Check-in version 3 requires the first fragment to be present as zero.
        // The schema preserves these explicit zeros instead of omitting defaults.
        let body = CHECKIN.encode({
          androidId: 0,
          checkin: {
            build: {
              fingerprint: CLIENT.fingerprint,
              hardware: CLIENT.device,
              brand: 'google',
              clientId: 'android-google',
              device: CLIENT.device,
              sdkVersion: CLIENT.sdk,
              model: CLIENT.model,
              manufacturer: CLIENT.manufacturer,
              product: CLIENT.device,
            },
            lastCheckinMs: 0,
          },
          locale: 'en',
          loggingId: 1234567890,
          timeZone: 'GMT',
          version: 3,
          macAddressType: ['wifi'],
          fragment: 0,
          userSerialNumber: 0,
        }).finish();
        let bytes = Buffer.from(
          await fetchWrapper(
            fetchWrapper.POST,
            'https://android.clients.google.com/checkin',
            { ...REGISTRATION_OPTIONS, signal, headers: { 'Content-Type': 'application/x-protobuf' } },
            Buffer.from(body),
          ).then((response) => response.arrayBuffer()),
        );
        current();
        // Shared protobuf decoding uses Number for int64. Read these fixed64
        // credentials directly so no Android ID or security-token bits are lost.
        let reader = protobuf.Reader.create(bytes);
        let checkin = {};
        while (reader.pos < reader.len) {
          let tag = reader.uint32();
          let field = tag >>> 3;
          if ([7, 8].includes(field) === true && (tag & 7) === 1) {
            checkin[field === 7 ? 'androidId' : 'securityToken'] = bytes.readBigUInt64LE(reader.pos).toString();
            reader.pos += 8;
          } else {
            reader.skipType(tag & 7);
          }
        }
        if (GoogleHomePush.#validReceiverCredentials(checkin) !== true) {
          throw new Error('Invalid checkin');
        }
        enrollment.checkin = checkin;
        this.#options.onEnrollment?.(enrollment);
      }
      if (enrollment.fis === undefined || enrollment.fisExpires <= Date.now() + 60000) {
        let renew = enrollment.fis !== undefined;
        // Firebase tokens expire independently of the Android receiver credentials.
        let url = renew === true ? INSTALL + '/' + enrollment.fid + '/authTokens:generate' : INSTALL;
        let body = JSON.stringify(
          renew === true
            ? { installation: { appId: APP_ID, sdkVersion: 'a:' + CLIENT.installations } }
            : { fid: enrollment.fid, appId: APP_ID, authVersion: 'FIS_v2', sdkVersion: 'a:' + CLIENT.installations },
        );
        let headers = {
          ...HEADERS,
          'Content-Type': 'application/json',
          ...(renew === true ? { Authorization: 'FIS_v2 ' + enrollment.fis.refreshToken } : {}),
        };
        let result = undefined;
        try {
          result = await fetchWrapper(fetchWrapper.POST, url, { ...REGISTRATION_OPTIONS, signal, headers }, body);
        } catch (error) {
          // Firebase treats 401/404 on renewal as an invalid installation. Let the
          // receiver's normal backoff provision a fresh route on the next attempt.
          if (renew === true && (error?.status === 401 || error?.status === 404)) {
            current();
            this.#enrollment = undefined;
            if (this.#options.enrollmentState !== undefined) {
              this.#options.enrollmentState.state = undefined;
            }
            this.#options.onEnrollment?.(undefined);
            this.#options.log?.debug?.('Firebase rejected Google Home push enrollment; registering again on retry');
          }
          throw error;
        }
        let response = await result.json();
        current();
        let auth = renew === true ? response : response.authToken;
        if (
          typeof auth?.token !== 'string' ||
          auth.token === '' ||
          /^[1-9][0-9]*s$/.test(auth.expiresIn ?? '') !== true ||
          (renew === false && (typeof response.refreshToken !== 'string' || response.refreshToken === ''))
        ) {
          throw new Error('Invalid Firebase registration');
        }
        enrollment.fis = renew === true ? { ...enrollment.fis, authToken: auth } : response;
        enrollment.fisExpires = Date.now() + Math.min(Number(auth.expiresIn.slice(0, -1)), 604800) * 1000;
        this.#options.onEnrollment?.(enrollment);
      }
      if (enrollment.gcmToken === undefined) {
        // Bind the installation and Android receiver to a GCM routing token.
        // A Firebase auth-token renewal alone does not replace this cached route.
        let form = new URLSearchParams({
          'X-subtype': SENDER,
          sender: SENDER,
          'X-app_ver': CLIENT.appVersionCode,
          'X-osv': String(CLIENT.sdk),
          'X-cliv': 'fcm-' + CLIENT.messaging,
          'X-gmsv': CLIENT.gmsVersion,
          'X-appid': enrollment.fid,
          'X-scope': '*',
          'X-Goog-Firebase-Installations-Auth': enrollment.fis.authToken.token,
          'X-gmp_app_id': APP_ID,
          'X-firebase-app-name-hash': 'R1dAH9Ui7M-ynoznwBdw01tLxhI',
          // Android heartbeat telemetry is optional; this receiver does not collect it.
          'X-app_ver_name': CLIENT.appVersion,
          app: APP,
          device: enrollment.checkin.androidId,
          app_ver: CLIENT.appVersionCode,
          gcm_ver: CLIENT.gmsVersion,
          plat: '0',
          cert: CERT,
          target_ver: String(CLIENT.targetSdk),
        });
        for (let attempt = 0; attempt < 2; attempt++) {
          let response = await fetchWrapper(
            fetchWrapper.POST,
            'https://android.clients.google.com/c2dm/register3',
            {
              ...REGISTRATION_OPTIONS,
              signal,
              headers: {
                Authorization: 'AidLogin ' + enrollment.checkin.androidId + ':' + enrollment.checkin.securityToken,
                app: APP,
                gcm_ver: CLIENT.gmsVersion,
                'User-Agent': 'Android-GCM/1.5 (' + CLIENT.model + ' ' + CLIENT.build + ')',
                'Content-Type': 'application/x-www-form-urlencoded',
              },
            },
            form.toString(),
          ).then((response) => response.text());
          current();
          // Fresh check-ins can return this HTTP-success error before accepting
          // the same registration on retry. Keep one cancellable retry here,
          // before any MCS socket exists; other failures use receiver backoff.
          if (response === 'Error=PHONE_REGISTRATION_ERROR' && attempt === 0) {
            this.#options.log?.debug?.('Google Home push registration not ready; retrying');
            await delay(PUSH_RETRY_INITIAL, undefined, { signal });
            current();
            continue;
          }
          if (/^token=\S+$/.test(response) !== true) {
            throw new Error('Invalid GCM registration');
          }
          enrollment.gcmToken = response.slice(6);
          this.#options.onEnrollment?.(enrollment);
          break;
        }
      }
      current();
      // Bind the existing route to the current Google account on every registration.
      // Construct uint64 from exact bits; fromObject would round the Android ID.
      let id = BigInt(enrollment.checkin.androidId);
      let body = TARGET.encode({
        feedId: 'home_pulsar',
        appInfo: {
          field1: 3,
          appAndTokenData: {
            subdata: {
              notificationToken: enrollment.gcmToken,
              appId: APP,
              deviceId: { low: Number(id & 0xffffffffn), high: Number(id >> 32n), unsigned: true },
              field4: 0,
            },
          },
        },
        // Fixed client-profile metadata describes the registration protocol,
        // not hardware detected on the machine running Homebridge.
        deviceInfo: {
          languageCode: 'en-US',
          deviceAndChannelData: {
            field2: 1070596096,
            appVersion: CLIENT.appVersion,
            field4: CLIENT.androidVersion,
            field5: CLIENT.build,
            deviceName: CLIENT.model,
            field7: CLIENT.sdk,
            deviceVendor: CLIENT.manufacturer,
            field9: 3,
            field10: CLIENT.notificationsBuild,
            fullDeviceName: CLIENT.model,
            field14: 1,
            field16: {},
            field17: { field1: { field2: 1 } },
            field18: 0,
            appVersionCode: CLIENT.appVersionCode,
          },
          timeZone: 'GMT',
        },
        miniAppInfo: { data: { senderId: Number(SENDER), notificationToken: enrollment.gcmToken } },
        field10: 7,
        field12: { value: 0 },
      }).finish();
      await fetchWrapper(
        fetchWrapper.POST,
        'https://notifications-pa.googleapis.com/v1/storetarget',
        {
          ...REGISTRATION_OPTIONS,
          signal,
          headers: {
            Authorization: 'Bearer ' + token,
            'Content-Type': 'application/x-protobuf',
            'x-server-token': '',
            'User-Agent': USER_AGENT,
          },
        },
        Buffer.from(body),
      ).then((response) => response.arrayBuffer());
      current();
      return { uuid: this.#options.uuid, ...enrollment.checkin };
    } catch {
      // Backend bodies can contain credentials; expose only this fixed public failure.
      throw new Error('Google Home push registration failed');
    }
  }

  static #validReceiverCredentials(credentials) {
    // Receiver credentials are exact uint64 decimal strings, never rounded JS numbers.
    return ['androidId', 'securityToken'].every(
      (key) =>
        typeof credentials?.[key] === 'string' &&
        /^[1-9][0-9]{0,19}$/.test(credentials[key]) === true &&
        BigInt(credentials[key]) <= 0xffffffffffffffffn,
    );
  }
}
