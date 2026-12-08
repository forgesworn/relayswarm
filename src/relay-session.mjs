// Runs unchanged in Node 22+ and in browsers: WebSocket, TextEncoder and
// crypto.getRandomValues are globals in both.
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from "nostr-tools/pure";
import { v2 as nip44 } from "nostr-tools/nip44";
import { matchFilter } from "nostr-tools/filter";

export const RELAYSWARM_VERSION = 3;
export const KIND_PRESENCE = 24170;
export const KIND_SIGNAL = 24171;
export const SWARM_TAG = "x";

const HEX64 = /^[0-9a-f]{64}$/u;
const TOKEN = /^[a-z0-9](?:[a-z0-9-]{0,31})$/u;
const MAX_RELAY_FRAME_BYTES = 1 * 1024 * 1024;
const MAX_PRESENCE_BYTES = 16 * 1024;
const MAX_SIGNAL_CIPHERTEXT_BYTES = 64 * 1024;
const MAX_SIGNAL_PLAINTEXT_BYTES = 8 * 1024;
const MAX_TICKET_BYTES = 2 * 1024;
const FUTURE_TOLERANCE_SECONDS = 30;
const CLOCK_SAMPLE_CAPACITY = 64;
// Ten seconds exceeds each of the first three retry delays.
const RECONNECT_STABLE_OPEN_MS = 10_000;
// NIP-44 conversation keys by peer pubkey. Deriving one is an ECDH, several
// times the cost of encrypting or decrypting a signal with it, and both
// directions of a pairwise exchange share the key. Bounded because anyone
// can sign a signal to us.
const CONVERSATION_KEY_CAPACITY = 256;

const utf8 = new TextEncoder();

function byteLength(value) {
  if (typeof value === "string") return utf8.encode(value).byteLength;
  if (value instanceof ArrayBuffer) return value.byteLength;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  return utf8.encode(String(value)).byteLength;
}

function randomHex(bytes) {
  return Array.from(globalThis.crypto.getRandomValues(new Uint8Array(bytes)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function eventTagValues(event, name) {
  if (!Array.isArray(event?.tags)) return [];
  return event.tags
    .filter((tag) => Array.isArray(tag) && tag.length >= 2 && tag[0] === name && typeof tag[1] === "string")
    .map((tag) => tag[1]);
}

const saturating = (value) => Math.min(Number.MAX_SAFE_INTEGER, value);

function uniqueTag(event, name) {
  const values = eventTagValues(event, name);
  return values.length === 1 ? values[0] : null;
}

function parseObject(text) {
  const value = JSON.parse(text);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a JSON object.");
  return value;
}

function validToken(value) {
  return typeof value === "string" && TOKEN.test(value);
}

function validRequestId(value) {
  return typeof value === "string" && value.length >= 8 && value.length <= 64 && /^[a-zA-Z0-9_-]+$/u.test(value);
}

function validateRelayUrl(value) {
  const url = new URL(String(value));
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "wss:" && !(url.protocol === "ws:" && loopback)) {
    throw new Error("Relay URLs must use wss://, except for loopback tests.");
  }
  url.username = "";
  url.password = "";
  url.hash = "";
  return url.toString();
}

export class RelayPool {
  constructor(urls, { label = "relay", WebSocketImpl = globalThis.WebSocket, connectTimeoutMs = 8_000, reconnect = false, reconnectMaxMs = 30_000, readyOnFirstRelay = false } = {}) {
    if (!Array.isArray(urls) || urls.length < 1 || urls.length > 8) throw new Error("RelayPool requires between one and eight relay URLs.");
    if (typeof WebSocketImpl !== "function") throw new Error("RelayPool requires a WebSocket implementation.");
    this.urls = [...new Set(urls.map(validateRelayUrl))];
    this.label = label;
    this.WebSocketImpl = WebSocketImpl;
    this.connectTimeoutMs = connectTimeoutMs;
    this.sockets = [];
    this.handlers = new Set();
    this.relayOpenHandlers = new Set();
    this.seen = new Set();
    this.connected = false;
    this.closed = false;
    this.connecting = null;
    this.pendingSockets = new Map();
    this.readyWaiters = new Set();
    // A long-lived swarm outlives a relay restart: with `reconnect`, a dropped
    // socket is re-dialled with jittered backoff and every live subscription is
    // re-sent. Short tests and the PoC keep the old one-shot behaviour.
    this.reconnect = reconnect;
    // A one-shot pool normally waits for every initial attempt. With this,
    // it is ready on the first usable relay instead, still fails only when
    // every attempt has, and later relays join as they open.
    this.readyOnFirstRelay = readyOnFirstRelay === true;
    this.reconnectMaxMs = reconnectMaxMs;
    this.subscriptions = new Map();
    this.retryTimers = new Set();
    this.published = 0;
    this.rejected = 0;
    // Diagnostics only: relay NOTICE-style timestamp refusals, and events the
    // `since` filter dropped (what a viewer with a fast clock would not see).
    this.rejectedTimestamp = 0;
    this.sinceDropped = 0;
    this.rejectHandlers = new Set();
  }

  async connect() {
    if (this.closed) throw new Error("RelayPool is closed.");
    if (this.connected && this.sockets.length) return;
    if (this.connecting) return this.connecting;
    this.connecting = this.#connect().finally(() => { this.connecting = null; });
    return this.connecting;
  }

  async #connect() {
    this.connected = true;
    // A reconnecting pool can start on one usable relay. Waiting for every
    // initial attempt lets an unreachable relay hold a healthy one hostage
    // until its connection timeout. Register before opening any socket.
    let waiter;
    const ready = this.reconnect || this.readyOnFirstRelay ? new Promise((resolve, reject) => this.readyWaiters.add(waiter = { resolve, reject })) : null;
    const settled = Promise.allSettled(this.urls.map((url) => this.#connectOne(url)));
    const unreachable = (results) => {
      const reasons = results.map((result) => result.status === "rejected" ? result.reason?.message : "").filter(Boolean);
      return new Error(`No relay reachable${reasons.length ? `: ${reasons.join("; ")}` : "."}`);
    };
    if (this.reconnect) {
      // All attempts remain owned by pendingSockets. Even after readiness,
      // observe their failures and retain the existing bounded retry policy.
      void settled.then((results) => {
        if (this.closed) return;
        results.forEach((result, index) => {
          if (result.status === "rejected") this.#redial(this.urls[index], 1);
        });
      }).catch((error) => waiter.reject(error));
      try {
        await ready;
        if (this.closed) throw new Error("RelayPool is closed.");
      } finally { this.readyWaiters.delete(waiter); }
      return;
    }
    if (ready) {
      // Ready on the first open socket; a slower relay joins when it opens.
      void settled.then((results) => { if (this.sockets.length === 0) waiter.reject(unreachable(results)); });
      try {
        await ready;
        if (this.closed) throw new Error("RelayPool is closed.");
      } finally { this.readyWaiters.delete(waiter); }
      return;
    }
    const results = await settled;
    if (this.closed) throw new Error("RelayPool is closed.");
    if (this.sockets.length === 0) throw unreachable(results);
    this.connected = true;
  }

  #connectOne(url, retryStep = 0) {
    return new Promise((resolve, reject) => {
      let settled = false, openedAt;
      const socket = new this.WebSocketImpl(url);
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pendingSockets.delete(socket);
        if (error) {
          try { socket.close(); } catch {}
          reject(error);
        }
        else resolve(socket);
      };
      const timer = setTimeout(() => {
        finish(new Error(`${url} timed out`));
      }, this.connectTimeoutMs);
      this.pendingSockets.set(socket, () => finish(new Error("RelayPool is closed.")));
      socket.addEventListener("open", () => {
        if (settled || this.closed) {
          try { socket.close(); } catch {}
          return;
        }
        openedAt = performance.now();
        this.sockets.push(socket);
        for (const [subscriptionId, filter] of this.subscriptions) socket.send(JSON.stringify(["REQ", subscriptionId, filter]));
        finish();
        for (const waiter of this.readyWaiters) waiter.resolve();
        this.readyWaiters.clear();
        // A session can replay its current ephemeral presence only to this
        // newly usable relay. Never replay old offers or broadcast globally.
        const publish = (event) => {
          if (this.closed || !this.sockets.includes(socket)) return false;
          try { socket.send(JSON.stringify(["EVENT", event])); this.published += 1; return true; } catch { return false; }
        };
        for (const handler of [...this.relayOpenHandlers]) { try { handler(publish); } catch {} }
      });
      socket.addEventListener("error", () => finish(new Error(`${url} failed to connect`)));
      socket.addEventListener("message", (message) => this.#onMessage(message.data));
      socket.addEventListener("close", () => {
        const wasOpen = this.sockets.includes(socket);
        this.sockets = this.sockets.filter((candidate) => candidate !== socket);
        finish(new Error(`${url} closed`));
        if (this.reconnect && this.connected && wasOpen) {
          const stable = performance.now() - openedAt >= RECONNECT_STABLE_OPEN_MS;
          this.#redial(url, stable ? 1 : retryStep + 1);
        }
      });
    });
  }

  #redial(url, attempt) {
    if (this.closed) return;
    const retryStep = Math.min(attempt, 5);
    const delay = Math.min(this.reconnectMaxMs, 1_000 * 2 ** retryStep) * (0.5 + Math.random() * 0.5);
    const timer = setTimeout(() => {
      this.retryTimers.delete(timer);
      if (!this.connected) return;
      this.#connectOne(url, retryStep).catch(() => {
        if (this.connected && !this.sockets.some((socket) => socket.url === url)) this.#redial(url, retryStep + 1);
      });
    }, delay);
    this.retryTimers.add(timer);
  }

  #onMessage(data) {
    if (this.closed) return;
    if (byteLength(data) > MAX_RELAY_FRAME_BYTES) return;
    let frame;
    try {
      frame = JSON.parse(String(data));
    } catch {
      return;
    }
    if (Array.isArray(frame) && frame[0] === "OK" && frame[2] === false) {
      this.rejected += 1;
      if (/created_at|timestamp|future|too (old|far|new)/i.test(String(frame[3] || ""))) {
        this.rejectedTimestamp = Math.min(Number.MAX_SAFE_INTEGER, this.rejectedTimestamp + 1);
      }
      for (const handler of this.rejectHandlers) {
        try { handler({ id: frame[1], message: String(frame[3] || "") }); } catch {}
      }
      return;
    }
    if (!Array.isArray(frame) || frame[0] !== "EVENT" || !frame[2] || typeof frame[2] !== "object") return;
    const event = frame[2];
    const filter = this.subscriptions.get(frame[1]);
    // Reject unsolicited/misrouted frames cheaply, before Schnorr work or
    // deduplication. A relay cannot widen a recipient-scoped subscription.
    try {
      if (filter && !matchFilter(filter, event) && filter.since && Number.isSafeInteger(event.created_at)
        && event.created_at < filter.since && matchFilter({ ...filter, since: undefined }, event)) {
        this.sinceDropped = Math.min(Number.MAX_SAFE_INTEGER, this.sinceDropped + 1);
      }
    } catch {}
    try {
      if (!filter || !matchFilter(filter, event) || typeof event.id !== "string" || this.seen.has(event.id) || !verifyEvent(event)) return;
    } catch { return; }
    this.seen.add(event.id);
    if (this.seen.size > 10_000) this.seen.delete(this.seen.values().next().value);
    for (const handler of this.handlers) handler(event);
  }

  subscribe(filter) {
    if (!this.connected || this.sockets.length === 0) throw new Error("RelayPool is not connected.");
    if (this.subscriptions.size >= 32) throw new Error("Relay subscription capacity reached.");
    const subscriptionId = randomHex(8);
    const frame = JSON.stringify(["REQ", subscriptionId, filter]);
    this.subscriptions.set(subscriptionId, filter);
    for (const socket of this.sockets) socket.send(frame);
    return subscriptionId;
  }

  unsubscribe(subscriptionId) {
    if (!this.subscriptions.delete(subscriptionId)) return;
    for (const socket of this.sockets) {
      try { socket.send(JSON.stringify(["CLOSE", subscriptionId])); } catch {}
    }
  }

  onReject(handler) {
    this.rejectHandlers.add(handler);
    return () => this.rejectHandlers.delete(handler);
  }

  onEvent(handler) {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  onRelayOpen(handler) {
    this.relayOpenHandlers.add(handler);
    return () => this.relayOpenHandlers.delete(handler);
  }

  publish(event) {
    if (!this.connected || this.sockets.length === 0) throw new Error("RelayPool has no connected relay.");
    const frame = JSON.stringify(["EVENT", event]);
    for (const socket of this.sockets) socket.send(frame);
    this.published += 1;
  }

  close() {
    this.closed = true;
    this.connected = false;
    for (const timer of this.retryTimers) clearTimeout(timer);
    this.retryTimers.clear();
    this.subscriptions.clear();
    this.rejectHandlers.clear();
    for (const cancel of [...this.pendingSockets.values()]) cancel();
    this.pendingSockets.clear();
    for (const waiter of this.readyWaiters) waiter.reject(new Error("RelayPool is closed."));
    this.readyWaiters.clear();
    for (const socket of this.sockets) {
      try { socket.close(); } catch {}
    }
    this.sockets = [];
    this.handlers.clear();
    this.relayOpenHandlers.clear();
    this.seen.clear();
  }
}

export class RelaySwarmSession {
  #lastPresence = null;
  #unsubscribeRelayOpen = null;
  #conversationKeys = new Map();
  #conversationKeyOwner = null;
  constructor({ pool, swarmId, secretKey = generateSecretKey(), maxEventAgeSeconds = 120 } = {}) {
    if (!pool) throw new Error("RelaySwarmSession requires a relay pool.");
    if (typeof swarmId !== "string" || swarmId.length < 8 || swarmId.length > 128) throw new Error("Invalid swarm identifier.");
    this.pool = pool;
    this.swarmId = swarmId;
    this.secretKey = secretKey;
    this.pubkey = getPublicKey(secretKey);
    this.maxEventAgeSeconds = maxEventAgeSeconds;
    this.presenceHandlers = new Set();
    this.signalHandlers = new Set();
    this.errorHandlers = new Set();
    this.started = false;
    this.unsubscribe = null;
    this.subscriptionIds = [];
    // Local counts only. A peer whose clock is wrong is otherwise invisible:
    // its events fail the age window and it looks like a NAT or relay fault.
    this.clock = { aheadRejected: 0, staleRejected: 0, maxAheadSeconds: 0, signalAges: [] };
  }

  /**
   * Swarm events rejected by the age window, and the age of validated signals
   * on arrival. A signal is published just before it is sent, so its age is
   * relay delay plus the sender's clock offset: a median well above zero
   * suggests this clock is ahead of peers, well below zero that it is behind.
   * Stale rejections also include relay history older than the window.
   */
  clockDiagnostics() {
    const ages = [...this.clock.signalAges].sort((a, b) => a - b);
    return {
      aheadRejected: this.clock.aheadRejected,
      staleRejected: this.clock.staleRejected,
      maxAheadSeconds: this.clock.maxAheadSeconds,
      signalSamples: ages.length,
      signalAgeMedianSeconds: ages.length ? ages[Math.floor(ages.length / 2)] : null,
    };
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.unsubscribe = this.pool.onEvent((event) => this.#receive(event));
    const filter = { [`#${SWARM_TAG}`]: [this.swarmId], since: Math.floor(Date.now() / 1000) - 2 };
    try {
      this.#unsubscribeRelayOpen = this.pool.onRelayOpen?.((publish) => {
        if (!this.started || !this.#lastPresence) return;
        const age = Math.floor(Date.now() / 1000) - this.#lastPresence.created_at;
        if (!Number.isFinite(age) || !Number.isFinite(this.maxEventAgeSeconds) || age < -FUTURE_TOLERANCE_SECONDS || age > this.maxEventAgeSeconds) {
          this.#lastPresence = null;
          return;
        }
        publish(this.#lastPresence);
      });
      // Native initialisation and periodic announcements can take longer than
      // the signal replay window. Presence remains advisory and age-checked.
      this.subscriptionId = this.pool.subscribe({ ...filter, since: Math.floor(Date.now() / 1000) - this.maxEventAgeSeconds, kinds: [KIND_PRESENCE] });
      this.subscriptionIds.push(this.subscriptionId);
      this.subscriptionIds.push(this.pool.subscribe({ ...filter, kinds: [KIND_SIGNAL], "#p": [this.pubkey] }));
    } catch (error) {
      for (const id of this.subscriptionIds) this.pool.unsubscribe?.(id);
      this.subscriptionIds = [];
      this.unsubscribe?.(); this.unsubscribe = null; this.started = false;
      this.#unsubscribeRelayOpen?.(); this.#unsubscribeRelayOpen = null; this.#lastPresence = null;
      throw error;
    }
  }

  onPresence(handler) {
    this.presenceHandlers.add(handler);
    return () => this.presenceHandlers.delete(handler);
  }

  onSignal(handler) {
    this.signalHandlers.add(handler);
    return () => this.signalHandlers.delete(handler);
  }

  onError(handler) {
    this.errorHandlers.add(handler);
    return () => this.errorHandlers.delete(handler);
  }

  /**
   * `open` says whether this peer can take another link: capacity now, or a
   * link it would rotate out for a newcomer. Optional and advisory - a swarm
   * where everyone is full still works, it just costs the newcomer a refused
   * offer to find out.
   */
  announcePresence({ role, transports = [], have = [], open, ticket } = {}) {
    if (ticket !== undefined && !validTicket(ticket)) throw new Error("Invalid presence ticket.");
    if (!validToken(role)) throw new Error("Invalid presence role.");
    if (!Array.isArray(transports) || transports.length > 8) throw new Error("Invalid transport capability list.");
    if (!Array.isArray(have) || have.length > 32 || have.some((hash) => !HEX64.test(hash))) throw new Error("Invalid object hash list.");
    const normalizedTransports = transports.map((transport) => {
      if (!transport || typeof transport !== "object" || !validToken(transport.type) || !HEX64.test(transport.publicKey)
        || (transport.obj !== undefined && !validObjectFraming(transport.obj))) {
        throw new Error("Invalid transport capability.");
      }
      return { type: transport.type, publicKey: transport.publicKey, ...(transport.obj === undefined ? {} : { obj: transport.obj }) };
    });
    const content = JSON.stringify({
      v: RELAYSWARM_VERSION,
      role,
      transports: normalizedTransports,
      have: [...new Set(have)],
      ...(open === undefined ? {} : { open: Boolean(open) }),
      ...(ticket === undefined ? {} : { ticket }),
    });
    if (byteLength(content) > MAX_PRESENCE_BYTES) throw new Error("Presence payload is too large.");
    const event = finalizeEvent({
      kind: KIND_PRESENCE,
      created_at: Math.floor(Date.now() / 1000),
      tags: [[SWARM_TAG, this.swarmId]],
      content,
    }, this.secretKey);
    this.pool.publish(event);
    // Own the envelope: a host mutating the returned event cannot alter a
    // later relay replay. This is one bounded presence, never a signal queue.
    this.#lastPresence = JSON.parse(JSON.stringify(event));
    return event;
  }

  sendSignal(toPubkey, { type, transport, requestId, payload = {} } = {}) {
    if (!HEX64.test(toPubkey)) throw new Error("Invalid signal recipient.");
    if (!validToken(type) || !validToken(transport) || !validRequestId(requestId)) throw new Error("Invalid signal envelope.");
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Invalid signal payload.");
    const plaintext = JSON.stringify({ v: RELAYSWARM_VERSION, type, transport, requestId, payload });
    if (byteLength(plaintext) > MAX_SIGNAL_PLAINTEXT_BYTES) throw new Error("Signal payload is too large.");
    const content = nip44.encrypt(plaintext, this.#conversationKey(toPubkey));
    const event = finalizeEvent({
      kind: KIND_SIGNAL,
      created_at: Math.floor(Date.now() / 1000),
      tags: [[SWARM_TAG, this.swarmId], ["p", toPubkey]],
      content,
    }, this.secretKey);
    this.pool.publish(event);
    return event;
  }

  waitForPresence(predicate, timeoutMs = 15_000) {
    return this.#wait(this.presenceHandlers, predicate, timeoutMs, "Timed out waiting for RelaySwarm presence.");
  }

  waitForSignal(predicate, timeoutMs = 15_000) {
    return this.#wait(this.signalHandlers, predicate, timeoutMs, "Timed out waiting for RelaySwarm signal.");
  }

  #wait(handlers, predicate, timeoutMs, message) {
    return new Promise((resolve, reject) => {
      const handler = (value) => {
        let matches = false;
        try { matches = predicate(value); } catch (error) {
          clearTimeout(timer);
          handlers.delete(handler);
          reject(error);
          return;
        }
        if (!matches) return;
        clearTimeout(timer);
        handlers.delete(handler);
        resolve(value);
      };
      const timer = setTimeout(() => {
        handlers.delete(handler);
        reject(new Error(message));
      }, timeoutMs);
      handlers.add(handler);
    });
  }

  #receive(event) {
    if (event.pubkey === this.pubkey || (event.kind !== KIND_PRESENCE && event.kind !== KIND_SIGNAL)) return;
    if (!Number.isSafeInteger(event.created_at) || uniqueTag(event, SWARM_TAG) !== this.swarmId) return;
    const age = Math.floor(Date.now() / 1000) - event.created_at;
    if (age < -FUTURE_TOLERANCE_SECONDS) {
      this.clock.aheadRejected = saturating(this.clock.aheadRejected + 1);
      this.clock.maxAheadSeconds = Math.max(this.clock.maxAheadSeconds, saturating(-age));
      return;
    }
    if (age > this.maxEventAgeSeconds) {
      this.clock.staleRejected = saturating(this.clock.staleRejected + 1);
      return;
    }
    try {
      if (event.kind === KIND_PRESENCE) this.#receivePresence(event);
      else this.#receiveSignal(event);
    } catch {
      // Public relays are adversarial input. Invalid events are ignored.
    }
  }

  #receivePresence(event) {
    if (byteLength(event.content) > MAX_PRESENCE_BYTES || eventTagValues(event, "p").length !== 0) return;
    const payload = parseObject(event.content);
    if (payload.v !== RELAYSWARM_VERSION || !validToken(payload.role)) return;
    if (!Array.isArray(payload.transports) || payload.transports.length > 8) return;
    if (!Array.isArray(payload.have) || payload.have.length > 32 || payload.have.some((hash) => !HEX64.test(hash))) return;
    const transports = payload.transports.map((transport) => {
      if (!transport || typeof transport !== "object" || !validToken(transport.type) || !HEX64.test(transport.publicKey)) {
        throw new Error("Invalid transport capability.");
      }
      // `obj` is the object framing version; absent or invalid reads as 1.
      return { type: transport.type, publicKey: transport.publicKey, ...(validObjectFraming(transport.obj) ? { obj: transport.obj } : {}) };
    });
    // `open` is advisory and optional; anything but a boolean reads as unknown.
    const open = typeof payload.open === "boolean" ? payload.open : null;
    // `ticket` is opaque here: what it proves is the host page's business.
    const ticket = validTicket(payload.ticket) ? payload.ticket : null;
    this.#dispatch(this.presenceHandlers, { from: event.pubkey, event, payload: { ...payload, transports, open, ticket } });
  }

  #receiveSignal(event) {
    if (byteLength(event.content) > MAX_SIGNAL_CIPHERTEXT_BYTES || uniqueTag(event, "p") !== this.pubkey) return;
    const plaintext = nip44.decrypt(event.content, this.#conversationKey(event.pubkey));
    if (byteLength(plaintext) > MAX_SIGNAL_PLAINTEXT_BYTES) return;
    const payload = parseObject(plaintext);
    if (payload.v !== RELAYSWARM_VERSION || !validToken(payload.type) || !validToken(payload.transport) || !validRequestId(payload.requestId)) return;
    if (!payload.payload || typeof payload.payload !== "object" || Array.isArray(payload.payload)) return;
    // Presence can be relay history, and anyone can sign a signal to us, so
    // only live signals that decrypt and validate inform the median age.
    if (this.clock.signalAges.length >= CLOCK_SAMPLE_CAPACITY) this.clock.signalAges.shift();
    this.clock.signalAges.push(Math.floor(Date.now() / 1000) - event.created_at);
    this.#dispatch(this.signalHandlers, { from: event.pubkey, event, payload });
  }

  // The pairwise key for `pubkey`, derived once per session secret key and
  // kept in a small least-recently-used map. A failed derivation is not kept.
  #conversationKey(pubkey) {
    if (this.#conversationKeyOwner !== this.secretKey) {
      this.#conversationKeys.clear();
      this.#conversationKeyOwner = this.secretKey;
    }
    let key = this.#conversationKeys.get(pubkey);
    if (key) this.#conversationKeys.delete(pubkey);
    else {
      key = nip44.utils.getConversationKey(this.secretKey, pubkey);
      if (this.#conversationKeys.size >= CONVERSATION_KEY_CAPACITY) this.#conversationKeys.delete(this.#conversationKeys.keys().next().value);
    }
    this.#conversationKeys.set(pubkey, key);
    return key;
  }

  #dispatch(handlers, value) {
    for (const handler of handlers) {
      Promise.resolve().then(() => handler(value)).catch((error) => {
        for (const errorHandler of this.errorHandlers) errorHandler(error);
      });
    }
  }

  close() {
    this.unsubscribe?.();
    this.#unsubscribeRelayOpen?.(); this.#unsubscribeRelayOpen = null; this.#lastPresence = null;
    this.#conversationKeys.clear(); this.#conversationKeyOwner = null;
    for (const id of this.subscriptionIds) this.pool.unsubscribe?.(id);
    this.subscriptionIds = [];
    this.unsubscribe = null;
    this.started = false;
    this.presenceHandlers.clear();
    this.signalHandlers.clear();
    this.errorHandlers.clear();
  }
}

/** Object framing version in a transport capability: an integer 1 to 15. */
function validObjectFraming(value) { return Number.isSafeInteger(value) && value >= 1 && value <= 15; }

/** A ticket is an opaque string the host page issues and checks; bounded so presence stays small. */
export function validTicket(ticket) {
  return typeof ticket === "string" && ticket.length > 0 && byteLength(ticket) <= MAX_TICKET_BYTES;
}
