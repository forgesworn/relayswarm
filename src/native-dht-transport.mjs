import { createRequire } from "node:module";
import { DEFAULT_MAX_OBJECT_BYTES } from "./object-transfer.mjs";

export const NATIVE_TRANSPORT = "hyperdht-v1";
export const NATIVE_RUNTIME_ERROR = "ERR_RELAYSWARM_NATIVE_RUNTIME";

const require = createRequire(import.meta.url);
const HEX64 = /^[0-9a-f]{64}$/u;
const MAX_AUTHORIZATION_MS = 60_000;

function hex(value) {
  return Buffer.from(value).toString("hex");
}

function withTimeout(promise, timeoutMs, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

export class NativeDhtTransport {
  constructor({ bootstrap, keyPair, connectionTimeoutMs = 15_000, maxAuthorizations = 256, maxConnections = 16, transferTimeoutMs = 30_000 } = {}) {
    // A consumer can resolve a newer UDX addon than the repository lockfile.
    // Check the runtime before Node attempts native addon registration.
    if (!(Number(process.versions.napi) >= 10)) {
      throw Object.assign(new Error("RelaySwarm native peers require Node-API 10. Use Node.js 22.14 or later in the 22 series, or Node.js 24 or newer."), { code: NATIVE_RUNTIME_ERROR });
    }
    const DHT = require("hyperdht");
    this.keyPair = keyPair === undefined ? DHT.keyPair() : keyPair;
    this.publicKey = hex(this.keyPair.publicKey);
    this.connectionTimeoutMs = connectionTimeoutMs;
    this.authorizations = new Map();
    this.connections = new Set();
    this.maxAuthorizations = maxAuthorizations;
    this.maxConnections = maxConnections;
    this.transferTimeoutMs = transferTimeoutMs;
    this.server = null;
    this.connectionHandler = null;
    this.closed = false;
    this.dht = new DHT({ ...(bootstrap ? { bootstrap } : {}), keyPair: this.keyPair });
  }

  async ready() {
    if (this.closed) throw new Error("Native transport is closed.");
    await withTimeout(this.dht.fullyBootstrapped(), this.connectionTimeoutMs, "Native DHT bootstrap timed out.");
  }

  async listen(connectionHandler) {
    if (this.server) throw new Error("Native transport is already listening.");
    if (typeof connectionHandler !== "function") throw new Error("Native transport requires a connection handler.");
    this.connectionHandler = connectionHandler;
    this.server = this.dht.createServer({
      firewall: (remotePublicKey) => {
        const key = hex(remotePublicKey);
        const authorization = this.authorizations.get(key);
        if (!authorization || authorization.expiresAt <= Date.now()) {
          this.authorizations.delete(key);
          return true;
        }
        return false;
      },
    });
    this.server.on("connection", (socket) => this.#accept(socket));
    this.server.on("error", () => {});
    await withTimeout(this.server.listen(this.keyPair), this.connectionTimeoutMs, "Native DHT server did not start.");
    return this.publicKey;
  }

  authorize({ transportPublicKey, nostrPubkey, requestId, sha256, size, lifetimeMs = 30_000 } = {}) {
    if (this.closed) throw new Error("Native transport is closed.");
    if (!HEX64.test(transportPublicKey) || !HEX64.test(nostrPubkey) || !HEX64.test(sha256)) throw new Error("Invalid native transport authorization.");
    if (typeof requestId !== "string" || requestId.length < 8 || requestId.length > 64) throw new Error("Invalid native transport request identifier.");
    if (!Number.isSafeInteger(size) || size < 0 || size > DEFAULT_MAX_OBJECT_BYTES) throw new Error("Invalid native transport object size.");
    if (!Number.isSafeInteger(lifetimeMs) || lifetimeMs < 1_000 || lifetimeMs > MAX_AUTHORIZATION_MS) throw new Error("Invalid native transport authorization lifetime.");
    for (const [key, value] of this.authorizations) if (value.expiresAt <= Date.now()) this.authorizations.delete(key);
    if (!this.authorizations.has(transportPublicKey) && this.authorizations.size >= this.maxAuthorizations) throw new Error("Native authorization capacity reached.");
    this.authorizations.set(transportPublicKey, {
      transportPublicKey,
      nostrPubkey,
      requestId,
      sha256,
      size,
      expiresAt: Date.now() + lifetimeMs,
    });
  }

  async #accept(socket) {
    socket.on("error", () => {});
    const remotePublicKey = hex(socket.remotePublicKey);
    const authorization = this.authorizations.get(remotePublicKey);
    this.authorizations.delete(remotePublicKey);
    if (this.closed || !authorization || authorization.expiresAt <= Date.now() || this.connections.size >= this.maxConnections) {
      socket.destroy(new Error("Native transport connection was not authorized."));
      return;
    }
    this.connections.add(socket);
    const timer = setTimeout(() => socket.destroy(new Error("Native transfer timed out.")), this.transferTimeoutMs);
    const cleanup = () => { clearTimeout(timer); this.connections.delete(socket); };
    socket.once("close", cleanup);
    try {
      await this.connectionHandler(socket, authorization);
    } catch (error) {
      socket.destroy(error instanceof Error ? error : new Error("Native transport handler failed."));
    }
  }

  async connect(remotePublicKey) {
    if (!HEX64.test(remotePublicKey)) throw new Error("Invalid native transport peer key.");
    if (this.closed) throw new Error("Native transport is closed.");
    const socket = this.dht.connect(Buffer.from(remotePublicKey, "hex"), { keyPair: this.keyPair });
    socket.on("error", () => {});
    const started = performance.now();
    const opened = new Promise((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    await withTimeout((async () => {
      await opened;
      if (hex(socket.remotePublicKey) !== remotePublicKey) throw new Error("Native peer authenticated a different transport key.");
      // Noise open can precede the server's UDX connection handoff. Require
      // acknowledged handshake writes before sending the object request.
      if (await socket.flush() !== true) throw new Error("Native peer did not acknowledge connection readiness.");
      if (this.closed || socket.destroyed || socket.destroying) throw new Error("Native peer closed before connection readiness.");
      if (performance.now() - started >= this.connectionTimeoutMs) throw new Error("Native peer connection timed out.");
    })(), this.connectionTimeoutMs, "Native peer connection timed out.").catch((error) => {
      socket.destroy();
      throw error;
    });
    return socket;
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.authorizations.clear();
    for (const socket of this.connections) socket.destroy();
    this.connections.clear();
    if (this.server) {
      await this.server.close().catch(() => {});
      this.server = null;
    }
    await this.dht.destroy({ force: true }).catch(() => {});
  }
}
