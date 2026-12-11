#!/usr/bin/env node
import { createHash } from "node:crypto";
import { createServer as httpServer } from "node:http";
import { createServer as httpsServer } from "node:https";
import { lstat, readFile, open } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";
import { parseArgs, promisify } from "node:util";
import { brotliCompress, gzip, constants as zlib } from "node:zlib";
import { build } from "esbuild";
import { hlsInitOwnership } from "./hls-init-ownership.mjs";
import { createHlsPublisher, PublisherError } from "../src/hls-publisher.mjs";
import { createBlockingPlaylistReload, sendPlaylistResponse } from "./blocking-playlist-reload.mjs";
import { createOperatorControls, readOperatorTokenFile } from "./operator.mjs";
import { createAdmissionControls } from "./admission.mjs";
import { loadPublisherState } from "../src/publisher-state.mjs";
import { openPrivateJsonState } from "../src/private-json-state.mjs";
import { attachDemoRelay } from "./relay.mjs";
import { createMediaFixture } from "./media-fixture.mjs";
import { RelayPool } from "../src/relay-session.mjs";
import { readIceConfigFile } from "../src/ice-config.mjs";
import { createAccountBudgetControls } from "./account-budget.mjs";
import { createRequestDiagnostics } from "./request-diagnostics.mjs";
import { isCliEntry } from "../src/cli-entry.mjs";
import { createTurnCredentialService, validateTurnCredentialsUrl, validateTurnUrlProjection } from "./turn-credential-service.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const MAX_ADVERTISEMENT_BYTES = 16 * 1024;

async function exists(path) {
  try { await lstat(path); return true; }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
}

function sendBufferedResponse(request, response, status, type, body) {
  const bytes = Buffer.isBuffer(body) ? body : typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body);
  response.writeHead(status, { "content-type": type, "content-length": bytes.length });
  response.end(request.method === "HEAD" ? undefined : bytes);
}

const compressBrotli = promisify(brotliCompress), compressGzip = promisify(gzip);
const CODINGS = ["br", "gzip", "identity"];
const INLINE_POLICY_ENDPOINT = "/delivery-policy.json?session=1";

/** Fixed page assets, encoded once at startup with a strong ETag per coding. */
export async function staticAsset(type, body) {
  const identity = Buffer.from(body), tag = createHash("sha256").update(identity).digest("base64url");
  const [br, gz] = await Promise.all([
    compressBrotli(identity, { params: { [zlib.BROTLI_PARAM_QUALITY]: 6, [zlib.BROTLI_PARAM_SIZE_HINT]: identity.length } }),
    compressGzip(identity, { level: 6 }),
  ]);
  const representations = new Map([["identity", { bytes: identity, etag: `"${tag}"` }]]);
  for (const [coding, bytes] of [["br", br], ["gzip", gz]]) if (bytes.length < identity.length) representations.set(coding, { bytes, etag: `"${tag}-${coding}"` });
  return { type, representations };
}

/** Highest-weighted available coding; ties prefer br, gzip, then identity.
 * An absent header, or nothing acceptable, selects identity. */
export function acceptedCoding(header, available) {
  if (typeof header !== "string") return "identity";
  const weights = new Map();
  for (const entry of header.split(",")) {
    const [name, ...parameters] = entry.trim().toLowerCase().split(";").map((value) => value.trim());
    if (!name || weights.has(name)) continue;
    const quality = parameters.find((value) => value.startsWith("q="));
    weights.set(name, quality === undefined ? 1 : /^q=(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/u.test(quality) ? Number(quality.slice(2)) : 0);
  }
  const weight = (coding) => weights.get(coding) ?? weights.get("*") ?? (coding === "identity" ? 1 : 0);
  let selected = "identity", best = 0;
  for (const coding of CODINGS) if (available.has(coding) && weight(coding) > best) { selected = coding; best = weight(coding); }
  return selected;
}

/** If-None-Match uses weak comparison (RFC 9110, section 13.1.2). */
export function etagMatches(header, etag) {
  return typeof header === "string" && header.split(",").some((value) => {
    const tag = value.trim();
    return tag === "*" || tag.replace(/^W\//u, "") === etag;
  });
}

function sendStaticAsset(request, response, asset) {
  const coding = acceptedCoding(request.headers["accept-encoding"], asset.representations);
  const { bytes, etag } = asset.representations.get(coding);
  // Revalidate on every use; other routes keep no-store.
  const validators = { etag, vary: "accept-encoding", "cache-control": "no-cache" };
  if (etagMatches(request.headers["if-none-match"], etag)) { response.writeHead(304, validators); response.end(); return; }
  response.writeHead(200, { "content-type": asset.type, "content-length": bytes.length, ...(coding === "identity" ? {} : { "content-encoding": coding }), ...validators });
  response.end(request.method === "HEAD" ? undefined : bytes);
}

export function httpRange(header, size) {
  if (!header) return null;
  const match = /^bytes=(\d+)-(\d*)$/u.exec(header);
  if (!match) throw new PublisherError("Unsupported byte range.", 416);
  const start = Number(match[1]), end = match[2] ? Number(match[2]) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= size) throw new PublisherError("Unsatisfiable byte range.", 416);
  return { start, end: Math.min(end, size - 1) };
}

export async function startDemoServer({ mediaDir, manifest = "master.m3u8", host = "127.0.0.1", port = 0, publicUrl, tlsKey, tlsCert, relays = [], iceServers, iceTransportPolicy = "all",
  publisherState, requireExistingPublisherState = false, persistPublisherAdvertisement = false, operatorToken, operatorTokenFile, operatorState, telemetry = false, reportCapacity, reportTtlMs, operatorExtraStatus, beforeListen, hasFreshPublication,
  admissionOptions, accountBudget, turnCredentials, policySessionSnapshot = true, blockingPlaylistReload = true, mediaCapabilities = { parts: false }, allowEncryptedMedia = false, pieceCommitments = false, commitmentSecretKey, delegation, revokedDelegationIds = [], delegationRevocations = [], playbackQualification = false, qualificationTrackerOrigin } = {}) {
  if (!["all", "relay"].includes(iceTransportPolicy)) throw new Error("Invalid ICE transport policy; use all or relay.");
  // Programmatic compatibility option; there is no viewer control or CLI flag.
  if (typeof policySessionSnapshot !== "boolean") throw new Error("Invalid policy session snapshot option.");
  if (typeof blockingPlaylistReload !== "boolean") throw new Error("Invalid blocking playlist policy.");
  if (turnCredentials !== undefined) {
    if (!turnCredentials || typeof turnCredentials !== "object" || Array.isArray(turnCredentials) || iceServers !== undefined) throw new Error("Supply either static ICE servers or a TURN credential issuer.");
    validateTurnUrlProjection(turnCredentials.urlProjection);
    validateTurnCredentialsUrl(turnCredentials.url);
  }
  if (beforeListen !== undefined && typeof beforeListen !== "function") throw new Error("beforeListen must be a function.");
  if (hasFreshPublication !== undefined && typeof hasFreshPublication !== "function") throw new Error("hasFreshPublication must be a function.");
  if (typeof requireExistingPublisherState !== "boolean") throw new Error("Invalid publisher state recovery policy.");
  if (typeof persistPublisherAdvertisement !== "boolean") throw new Error("Invalid advertisement persistence policy.");
  let advertisementStatePath;
  if (persistPublisherAdvertisement) {
    const directory = typeof publisherState === "string" && dirname(resolve(publisherState));
    // The sidecar has exactly one owner, under this directory's operator lease.
    if (!directory || resolve(publisherState) !== join(directory, "publisher.json") ||
        typeof operatorState !== "string" || resolve(operatorState) !== join(directory, "operator.json")) {
      throw new Error("Durable advertisements require the broadcaster's private publisher and operator state.");
    }
    advertisementStatePath = join(directory, "publisher-advertisement.json");
  }
  if (qualificationTrackerOrigin !== undefined && (playbackQualification !== true || host !== "127.0.0.1" || publicUrl || tlsKey ||
      typeof qualificationTrackerOrigin !== "string" || !/^ws:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/u.test(qualificationTrackerOrigin))) {
    throw new Error("Qualification tracker must be a loopback WebSocket origin on the HTTP playback fixture.");
  }
  if (!mediaCapabilities || typeof mediaCapabilities.parts !== "boolean" || Object.keys(mediaCapabilities).some((key) => key !== "parts")) throw new Error("Invalid media capabilities.");
  if (Boolean(tlsKey) !== Boolean(tlsCert)) throw new Error("Supply both --tls-key and --tls-cert.");
  const publicBase = publicUrl ? new URL(publicUrl) : null;
  if (publicBase && (publicBase.protocol !== "https:" || publicBase.pathname !== "/" || publicBase.search || publicBase.hash || publicBase.username || publicBase.password)) throw new Error("--public-url must be an HTTPS origin, without credentials or a path.");
  if (!["localhost", "127.0.0.1", "::1"].includes(host) && !tlsKey && !publicBase) throw new Error("Remote browsers require HTTPS: configure TLS or --public-url behind an HTTPS proxy.");
  if (relays.length > 8 || relays.some((value) => { try { const url = new URL(value); return url.protocol !== "wss:" || Boolean(url.username || url.password); } catch { return true; } })) throw new Error("External relays must be 1-8 credential-free wss URLs.");
  if (operatorToken && operatorTokenFile) throw new Error("Supply only one operator token source.");
  const token = operatorTokenFile ? await readOperatorTokenFile(operatorTokenFile) : operatorToken;
  if (advertisementStatePath && await exists(advertisementStatePath)) requireExistingPublisherState = true;
  const state = publisherState || requireExistingPublisherState
    ? await loadPublisherState(publisherState, { manifest, requireExisting: requireExistingPublisherState }) : {};
  const publisher = await createHlsPublisher({ mediaDir, manifest, ...state, allowEncryptedMedia, pieceCommitments, commitmentSecretKey, delegation, revokedDelegationIds, delegationRevocations, retainLiveMedia: true });
  const playlistReload = createBlockingPlaylistReload({ publisher, enabled: blockingPlaylistReload });
  const hlsWorkerUrl = new URL(import.meta.resolve("hls.js/dist/hls.worker.js"));
  const [page, css, coreWasm, bundle, hlsWorker, hlsPackage, hlsLicense] = await Promise.all([
    readFile(join(here, "index.html")), readFile(join(here, "style.css")), readFile(join(here, "../src/browser/relayswarm-core.wasm")),
    build({ entryPoints: [join(here, "client.mjs")], bundle: true, format: "esm", platform: "browser", write: false, minify: true, logLevel: "silent", plugins: [hlsInitOwnership],
      define: { RELAYSWARM_PLAYBACK_QUALIFICATION: playbackQualification === true ? "true" : "false",
        RELAYSWARM_INLINE_POLICY_ENDPOINT: JSON.stringify(policySessionSnapshot ? INLINE_POLICY_ENDPOINT : null) } }),
    readFile(hlsWorkerUrl), readFile(new URL("../package.json", hlsWorkerUrl), "utf8"),
    readFile(new URL("../LICENSE", hlsWorkerUrl)),
  ]);
  const { version: hlsVersion } = JSON.parse(hlsPackage);
  const hlsWorkerPath = `/hls-transmuxer-${hlsVersion}.js`, hlsLicensePath = `/hls-transmuxer-${hlsVersion}.LICENSE.txt`;
  const staticAssets = new Map(await Promise.all([["/", "text/html; charset=utf-8", page], ["/style.css", "text/css; charset=utf-8", css],
    ["/client.js", "text/javascript; charset=utf-8", bundle.outputFiles[0].contents], ["/relayswarm-core.wasm", "application/wasm", coreWasm],
    [hlsWorkerPath, "text/javascript; charset=utf-8", hlsWorker], [hlsLicensePath, "text/plain; charset=utf-8", hlsLicense]]
    .map(async ([path, type, body]) => [path, await staticAsset(type, body)])));
  const admission = createAdmissionControls({ ...admissionOptions, swarmId: publisher.swarmId });
  const controls = createOperatorControls({ token, telemetry, reportCapacity, reportTtlMs, operatorExtraStatus, statePath: operatorState, admission,
    requestDiagnostics: () => requestDiagnostics.snapshot() });
  let requestDiagnostics, accountControls, turnControls;
  let base, activeMedia = 0;
  let advertisedStatus, advertisedAtMs, advertisedExpiryMs;
  const publicationStatus = () => !hasFreshPublication || hasFreshPublication() === true ? "live" : "ended";
  const publicSession = () => ({ v: 1, swarmId: publisher.swarmId, streamEvent: publisher.streamEvent,
    manifest: publisher.manifestPath, relays: relays.length ? relays : [`${base.replace(/^http/u, "ws")}/relay`],
    iceTransportPolicy, ...(iceServers ? { iceServers } : {}), ...(turnControls ? { turnCredentials: turnControls.descriptor() } : {}), ...(accountControls ? { accountBudget: accountControls.descriptor() } : {}), ...(publisher.delegation ? { delegation: publisher.delegation } : {}),
    ...(revokedDelegationIds.length ? { revokedDelegationIds } : {}), ...(delegationRevocations.length ? { delegationRevocations } : {}),
    admission: admission.descriptor(), mediaCapabilities: { ...mediaCapabilities }, streamAdvertisementEndpoint: "/stream.json", commitmentEndpoint: "/commitment",
    deliveryPolicyEndpoint: policySessionSnapshot ? INLINE_POLICY_ENDPOINT : "/delivery-policy.json", ...(policySessionSnapshot ? { deliveryPolicySession: "inline-v1" } : {}), experimental: true });
  const signingBudget = { count: 0, since: Date.now() };
  const handler = async (request, response) => {
    const requestStartedAt = performance.now();
    requestDiagnostics.observe(request, response);
    const connect = ["'self'", ...relays.map((value) => new URL(value).origin), base?.replace(/^http/u, "ws"), qualificationTrackerOrigin].filter(Boolean).join(" ");
    response.setHeader("content-security-policy", `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; media-src 'self' blob:; worker-src 'self' blob:; connect-src ${connect}; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`);
    response.setHeader("x-content-type-options", "nosniff");
    response.setHeader("referrer-policy", "no-referrer");
    response.setHeader("cache-control", "no-store");
    try {
      const url = new URL(request.url, "http://localhost");
      if (turnControls && await turnControls.handle(request, response, url.pathname, base)) return;
      if (accountControls && await accountControls.handle(request, response, url.pathname, base)) return;
      if (await controls.handle(request, response, url.pathname, base, publisher,
        policySessionSnapshot && url.pathname === "/delivery-policy.json" && url.search === "?session=1" ? publicSession : undefined)) return;
      if (await admission.handle(request, response, url.pathname, base)) return;
      if (request.method !== "GET" && request.method !== "HEAD") { response.writeHead(405, { allow: "GET, HEAD" }).end(); return; }
      const category = url.pathname === "/commitment" ? "commitment" : url.pathname.startsWith("/media/") ? "media" : null;
      if (category) {
        controls.origin[`${category}Requests`]++;
        const write = response.write.bind(response), end = response.end.bind(response);
        const count = (chunk, encoding) => { if (chunk && request.method !== "HEAD") controls.origin[`${category}ResponseBytes`] += Buffer.isBuffer(chunk) || chunk instanceof Uint8Array ? chunk.length : Buffer.byteLength(chunk, typeof encoding === "string" ? encoding : undefined); };
        response.write = (chunk, encoding, callback) => { count(chunk, encoding); return write(chunk, encoding, callback); };
        response.end = (chunk, encoding, callback) => { count(chunk, encoding); return end(chunk, encoding, callback); };
      }
      const send = (type, body) => sendBufferedResponse(request, response, 200, type, body);
      if (staticAssets.has(url.pathname)) {
        if (url.pathname === hlsWorkerPath) response.setHeader("link", `<${hlsLicensePath}>; rel="license"`);
        return sendStaticAsset(request, response, staticAssets.get(url.pathname));
      }
      if (url.pathname === "/stream.json") {
        if (advertisementStatePath && (!advertisement || advertisementPersistenceFailure || advertisedExpiryMs <= Date.now() ||
            advertisedStatus === "live" && publicationStatus() === "ended")) throw new PublisherError("Stream advertisement unavailable.", 503);
        return send("application/json", JSON.stringify(advertisement));
      }
      if (url.pathname === "/session.json") return send("application/json", JSON.stringify(publicSession()));
      if (url.pathname === "/commitment") {
        if (Date.now() - signingBudget.since >= 10000) { signingBudget.count = 0; signingBudget.since = Date.now(); }
        if (++signingBudget.count > 240) throw new PublisherError("Commitment request budget exceeded.", 429);
        const event = await publisher.commitment({ path: url.searchParams.get("path"), level: url.searchParams.get("level"), sequence: url.searchParams.get("sequence"),
          discontinuity: url.searchParams.get("cc"), rangeStart: url.searchParams.get("start"), rangeEnd: url.searchParams.get("end"), part: url.searchParams.get("part"),
          playlist: url.searchParams.get("playlist"), mediaType: url.searchParams.get("mediaType") ?? "main" });
        return send("application/json", JSON.stringify(event));
      }
      if (!url.pathname.startsWith("/media/")) { response.writeHead(404).end(); return; }
      if (activeMedia >= 32) throw new PublisherError("Media request limit reached.", 503);
      activeMedia++;
      let handle, stream;
      const cancellation = new AbortController();
      const cancel = () => cancellation.abort();
      response.once("close", cancel);
      request.once("aborted", cancel);
      try {
        if (extname(url.pathname) === ".m3u8") {
          const bytes = await playlistReload.read(url.pathname, url.searchParams, { signal: cancellation.signal, startedAt: requestStartedAt });
          if (response.destroyed || request.aborted) return;
          let range;
          try { range = httpRange(request.headers.range, bytes.length); }
          catch (error) { response.setHeader("content-range", `bytes */${bytes.length}`); throw error; }
          await sendPlaylistResponse(response, bytes, { range, head: request.method === "HEAD", signal: cancellation.signal });
          return;
        }
        let path;
        try { path = await publisher.media(url.pathname); }
        catch (error) {
          if (!(error instanceof PublisherError) || error.status !== 404) throw error;
          handle = await publisher.openRetiredMedia(url.pathname);
          if (!handle) throw error;
        }
        if (response.destroyed || request.aborted) return;
        handle ??= await open(path, "r");
        if (response.destroyed || request.aborted) return;
        const stat = await handle.stat();
        if (response.destroyed || request.aborted) return;
        if (!stat.isFile()) throw new PublisherError("Unknown media.", 404);
        let range;
        try { range = httpRange(request.headers.range, stat.size); }
        catch (error) { response.setHeader("content-range", `bytes */${stat.size}`); throw error; }
        const start = range?.start ?? 0, end = range?.end ?? stat.size - 1;
        const types = { ".m3u8": "application/vnd.apple.mpegurl", ".ts": "video/mp2t", ".mp4": "video/mp4", ".m4s": "video/mp4" };
        response.writeHead(range ? 206 : 200, { "content-type": types[extname(url.pathname)] || "application/octet-stream", "content-length": end - start + 1,
          "accept-ranges": "bytes", ...(range ? { "content-range": `bytes ${start}-${end}/${stat.size}` } : {}) });
        if (request.method === "HEAD") { response.end(); return; }
        stream = handle.createReadStream({ start, end });
        await pipeline(stream, response, { signal: cancellation.signal });
      } catch (error) {
        if (!cancellation.signal.aborted && !response.destroyed && !request.aborted) throw error;
      } finally {
        response.off("close", cancel);
        request.off("aborted", cancel);
        stream?.destroy();
        try { await handle?.close(); } finally { activeMedia--; }
      }
    } catch (error) {
      if (response.headersSent) { response.destroy(); return; }
      const status = error instanceof PublisherError ? error.status : error.code === "ENOENT" ? 404 : 500;
      sendBufferedResponse(request, response, status, "application/json", JSON.stringify({ error: status === 500 ? "Publisher unavailable." : error instanceof PublisherError ? error.message : "Unknown media." }));
    }
  };
  let server, relay, advertisement, renewal, closing, advertisementPool;
  let advertisementStore, previousAdvertisement, pendingAdvertisement, advertisementPersistenceFailure;
  try {
    if (turnCredentials !== undefined) turnControls = createTurnCredentialService(turnCredentials);
    if (accountBudget !== undefined) accountControls = createAccountBudgetControls(accountBudget);
    await accountControls?.ready();
    server = tlsKey ? httpsServer({ key: await readFile(tlsKey), cert: await readFile(tlsCert), maxHeaderSize: 8192 }, handler) : httpServer({ maxHeaderSize: 8192 }, handler);
    server.maxConnections = 128;
    server.requestTimeout = 10000; server.headersTimeout = 10000;
    // Outlast Caddy's 120s upstream idle pool; request deadlines remain separate.
    server.keepAliveTimeout = 130000;
    relay = relays.length ? null : attachDemoRelay(server, { swarmId: publisher.swarmId, origin: () => base, publisherEvent: publisher.streamEvent, admit: admission.verify });
    requestDiagnostics = createRequestDiagnostics();
    const startedAt = Math.floor(Date.now() / 1000);
    function publishAdvertisement(event) {
      relay?.publishStreamEvent(event);
      advertisementPool?.publish(event);
    }
    function signAdvertisement(status, previousEvent) {
      const relayUrls = relays.length ? relays : [`${base.replace(/^http/u, "ws")}/relay`];
      return publisher.advertisement({ manifestUrl: new URL(publisher.manifestPath, base).href, relays: relayUrls, status,
        starts: startedAt, previousEvent, allowLoopback: !publicBase && !tlsKey });
    }
    function exposeAdvertisement(event, status, publish = publishAdvertisement) {
      advertisement = event;
      advertisedStatus = status;
      advertisedAtMs = performance.now();
      publish(event);
    }
    const needsAdvertisement = (status) => status !== advertisedStatus || performance.now() - advertisedAtMs >= 60_000;
    function advertise(status, publish) {
      exposeAdvertisement(signAdvertisement(status, advertisement), status, publish);
    }
    function refreshAdvertisement(publish) {
      const status = publicationStatus();
      if (hasFreshPublication && !needsAdvertisement(status)) return false;
      advertise(status, publish);
      return true;
    }
    async function persistAdvertisement(status, relayFallback, shutdown = false) {
      if (advertisementPersistenceFailure) throw advertisementPersistenceFailure;
      const event = signAdvertisement(status, previousAdvertisement);
      if (Buffer.byteLength(JSON.stringify(event)) > MAX_ADVERTISEMENT_BYTES) throw new Error("Stream advertisement exceeds durable capacity.");
      try { await advertisementStore.write({ v: 1, event }); }
      catch (error) {
        // An error after rename has an uncertain durability outcome. Keep the
        // media available and stop advertising rather than reusing a timestamp.
        advertisementPersistenceFailure = new Error("Could not persist the broadcaster advertisement.", { cause: error });
        throw advertisementPersistenceFailure;
      }
      previousAdvertisement = event;
      if (!shutdown && closing) return;
      if (!shutdown && status !== publicationStatus()) {
        // A relay may have opened during the write. Reannounce the current
        // status on the next poll even if it returned to the old value.
        advertisedAtMs = -Infinity;
        return;
      }
      const expiryMs = Number(event.tags.find(([name]) => name === "expiration")[1]) * 1000;
      if (expiryMs <= Date.now()) return;
      advertisedExpiryMs = expiryMs;
      exposeAdvertisement(event, status, (update) => {
        relay?.publishStreamEvent(update);
        try { advertisementPool?.publish(update); }
        catch { relayFallback?.(update); }
      });
    }
    function refreshDurableAdvertisement(relayPublish) {
      if (pendingAdvertisement || closing || advertisementPersistenceFailure) return;
      const status = publicationStatus();
      if (!needsAdvertisement(status) && advertisedExpiryMs > Date.now()) { relayPublish?.(advertisement); return; }
      pendingAdvertisement = persistAdvertisement(status, relayPublish).finally(() => { pendingAdvertisement = undefined; });
      // The startup caller awaits the same promise. Background callers do not
      // queue writes or accumulate per-relay waiters on a stalled filesystem.
      pendingAdvertisement.catch(() => {});
      return pendingAdvertisement;
    }
    await controls.ready();
    if (advertisementStatePath) {
      advertisementStore = await openPrivateJsonState(advertisementStatePath, { maxBytes: MAX_ADVERTISEMENT_BYTES + 64 });
      const saved = await advertisementStore.read();
      if (saved !== null || await exists(advertisementStatePath)) {
        if (saved?.v !== 1 || !saved.event || typeof saved.event !== "object" || Array.isArray(saved.event)) throw new Error("Invalid durable broadcaster advertisement.");
        previousAdvertisement = saved.event;
      }
    }
    await beforeListen?.();
    await new Promise((done, reject) => { server.once("error", reject); server.listen(port, host, done); });
    const localHost = host === "127.0.0.1" ? "localhost" : host.includes(":") ? `[${host}]` : host === "0.0.0.0" ? "localhost" : host;
    base = publicBase?.origin || `${tlsKey ? "https" : "http"}://${localHost}:${server.address().port}`;
    relay?.publishStreamEvent(publisher.streamEvent);
    if (advertisementStore) await refreshDurableAdvertisement();
    else refreshAdvertisement();
    if (relays.length) {
      advertisementPool = new RelayPool(relays, { connectTimeoutMs: 5000, reconnect: true });
      advertisementPool.onRelayOpen((publish) => {
        if (closing) return;
        publish(publisher.streamEvent);
        if (advertisementStore) { refreshDurableAdvertisement(publish); return; }
        // Recheck publication before replaying to a relay that opened between polls.
        if (hasFreshPublication && refreshAdvertisement((event) => {
          try { advertisementPool.publish(event); }
          catch { publish(event); }
        })) return;
        publish(advertisement);
      });
      advertisementPool.connect().catch(() => {});
    }
    renewal = setInterval(() => {
      try {
        if (advertisementStore) refreshDurableAdvertisement();
        else refreshAdvertisement();
      } catch { /* HTTP remains available if advertisement refresh fails. */ }
    }, hasFreshPublication ? 1000 : 60_000); renewal.unref();
    return { base, publisher, relay, admission, playlistReloadMetrics: () => playlistReload.snapshot(), advertisement: () => structuredClone(advertisement), close() {
      if (closing) return closing;
      closing = (async () => {
        clearInterval(renewal);
        const failures = [];
        if (advertisementStore) {
          try {
            await pendingAdvertisement;
            await persistAdvertisement("ended", undefined, true);
          } catch (error) { failures.push(error); }
        } else { try { advertise("ended"); } catch {} }
        for (const cleanup of [() => playlistReload.close(), () => advertisementPool?.close(), () => relay?.close(), () => turnControls?.close(), () => accountControls?.close(),
          () => server.closeAllConnections(), () => new Promise((done, reject) => server.close((error) => error ? reject(error) : done())),
          () => controls.close(), () => requestDiagnostics.close()]) {
          try { await cleanup(); } catch (error) { failures.push(error); }
        }
        if (failures.length) throw failures[0];
      })();
      return closing;
    } };
  } catch (error) {
    clearInterval(renewal); requestDiagnostics?.close(); advertisementPool?.close(); server?.closeAllConnections();
    await Promise.allSettled([Promise.resolve().then(() => playlistReload.close()), Promise.resolve().then(() => relay?.close()), server?.listening && new Promise((done) => server.close(done)), Promise.resolve().then(() => controls.close()), Promise.resolve().then(() => accountControls?.close()), Promise.resolve().then(() => turnControls?.close())]);
    throw error;
  }
}

async function main() {
  const { values } = parseArgs({ options: { "media-dir": { type: "string" }, manifest: { type: "string", default: "master.m3u8" }, host: { type: "string", default: "127.0.0.1" }, port: { type: "string", default: "8787" },
    "public-url": { type: "string" }, "tls-key": { type: "string" }, "tls-cert": { type: "string" }, relay: { type: "string", multiple: true }, stun: { type: "string", multiple: true }, "ice-config": { type: "string" }, "ice-transport-policy": { type: "string", default: "all" }, "turn-credentials-url": { type: "string" }, "turn-url-projection": { type: "string", default: "issued" }, "publisher-state": { type: "string" }, "operator-token-file": { type: "string" }, "operator-state": { type: "string" }, "account-budget-state": { type: "string" }, "allow-encrypted-media": { type: "boolean", default: false }, "piece-commitments": { type: "boolean", default: false }, telemetry: { type: "boolean", default: false }, help: { type: "boolean" } } });
  if (values.help) { console.log("npm run demo -- [--media-dir DIR --manifest master.m3u8] [--host 127.0.0.1 --port 8787] [--public-url https://demo.example] [--tls-key FILE --tls-cert FILE] [--relay wss://relay.example] [--stun stun:stun.example:3478 | --ice-config FILE | --turn-credentials-url https://issuer.example/turn] [--ice-transport-policy all|relay] [--turn-url-projection issued|tls-tcp] [--publisher-state FILE] [--operator-token-file FILE] [--account-budget-state FILE] [--piece-commitments] [--telemetry]\nWithout --media-dir, ffmpeg generates a two-rendition live test stream. ICE configuration must be a private POSIX file; browser TURN credentials are disclosed to viewers. See docs/FIELD-TEST.md."); return; }
  if (!["all", "relay"].includes(values["ice-transport-policy"])) throw new Error("Invalid ICE transport policy; use all or relay.");
  validateTurnUrlProjection(values["turn-url-projection"]);
  if (values["turn-url-projection"] !== "issued" && values["turn-credentials-url"] === undefined) throw new Error("TURN URL projection requires --turn-credentials-url.");
  const port = Number(values.port);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new Error("Invalid port.");
  if (values.stun?.some((url) => !/^stuns?:[^\s]+$/u.test(url))) throw new Error("--stun requires a STUN URL.");
  if ([values.stun, values["ice-config"], values["turn-credentials-url"]].filter(value => value !== undefined).length > 1) throw new Error("Supply only one of --stun, --ice-config or --turn-credentials-url.");
  if (values["turn-credentials-url"] !== undefined) validateTurnCredentialsUrl(values["turn-credentials-url"]);
  const iceServers = values["ice-config"] ? await readIceConfigFile(values["ice-config"]) : values.stun?.map((urls) => ({ urls }));
  const fixture = values["media-dir"] ? null : await createMediaFixture({ live: true });
  let demo;
  const close = async () => {
    const results = await Promise.allSettled([Promise.resolve().then(() => demo?.close()), Promise.resolve().then(() => fixture?.close())]);
    const failed = results.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
  };
  try {
    demo = await startDemoServer({ mediaDir: values["media-dir"] || fixture.directory, manifest: values.manifest, host: values.host, port,
      publisherState: values["publisher-state"], operatorTokenFile: values["operator-token-file"], operatorToken: values["operator-token-file"] ? undefined : process.env.RELAYSWARM_OPERATOR_TOKEN, telemetry: values.telemetry,
      operatorState: values["operator-state"], ...(values["account-budget-state"] ? { accountBudget: { statePath: values["account-budget-state"] } } : {}), allowEncryptedMedia: values["allow-encrypted-media"], pieceCommitments: values["piece-commitments"],
      iceTransportPolicy: values["ice-transport-policy"], publicUrl: values["public-url"], tlsKey: values["tls-key"], tlsCert: values["tls-cert"], relays: values.relay,
      ...(iceServers ? { iceServers } : {}), ...(values["turn-credentials-url"] !== undefined ? { turnCredentials: { url: values["turn-credentials-url"], urlProjection: values["turn-url-projection"] } } : {}) });
    console.log(`RelaySwarm field-test player: ${demo.base}\n${values["publisher-state"] ? "Publisher identity is restored from the private server state file." : "Publisher key is ephemeral and stays on this server."} Press Ctrl-C to stop.`);
    let stopping = false;
    const stop = async () => { if (stopping) return; stopping = true; await close(); };
    for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => stop().catch((error) => { console.error(error.message); process.exitCode = 1; }));
  } catch (error) { await close().catch(() => {}); throw error; }
}

if (await isCliEntry(import.meta.url)) main().catch((error) => { console.error(error.message); process.exitCode = 1; });
