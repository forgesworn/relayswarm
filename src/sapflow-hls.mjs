import { get } from "node:http";
import { pipeline } from "node:stream/promises";
import { hlsInteger, parseHlsMaster, parseHlsMedia } from "./hls-media-catalogue.mjs";

const masterName = "index.m3u8";
const mediaName = "stream.m3u8";
const mediaPath = `/media/${mediaName}`;
const wholeReloadHeader = "x-sapflow-whole-reload";
const attachedMasterHeader = "x-sapflow-master";
const maxAttachedMasterBytes = 4096;
const objectTimeoutMs = 2000;
const maxReloadTimeoutMs = 30_000;
const sourcePath = /^\/live\/event-[a-z0-9-]{1,122}\/?$/u;
const initName = /^([a-f0-9]{12})_init(?:[1-9][0-9]{0,18})?\.mp4$/u;
const segmentName = /^([a-f0-9]{12})_seg(?:0|[1-9][0-9]{0,18})\.mp4$/u;
const segmentDuration = /^#EXTINF:([0-9]+(?:\.[0-9]+)?),$/u;
const programmeDateTime = /^#EXT-X-PROGRAM-DATE-TIME:(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)$/u;
const leadingGaps = 7;

const invalidOrigin = () => new Error("Sapflow origin must be an explicit loopback HTTP port and live event path.");
const invalidPlaylist = () => new Error("Unsupported or invalid Sapflow whole-segment playlist.");

export function validateSapflowOrigin(value) {
  // Check the spelling before URL normalises addresses, path segments and port 80.
  const match = typeof value === "string" && /^http:\/\/(127\.0\.0\.1|\[::1\]):(\d{1,5})(\/live\/event-[a-z0-9-]{1,122})\/?$/u.exec(value);
  const port = Number(match?.[2]);
  if (!match || !port || port > 65535) throw invalidOrigin();
  return new URL(`http://${match[1]}:${port}${match[3]}/`);
}

export function parseSapflowMaster(text) {
  const lines = text.split(/\r?\n/u).filter(Boolean);
  if (lines[0] !== "#EXTM3U" || lines.at(-1) !== mediaName || !lines.at(-2)?.startsWith("#EXT-X-STREAM-INF:")) {
    throw invalidPlaylist();
  }
  const header = new Set();
  for (const line of lines.slice(1, -2)) {
    if (!/^#EXT-X-(?:VERSION:[1-9]\d*|INDEPENDENT-SEGMENTS)$/u.test(line) || header.has(line.split(":", 1)[0])) {
      throw invalidPlaylist();
    }
    header.add(line.split(":", 1)[0]);
  }
  // Exclude alternate media and URI-bearing attributes even when the generic parser would ignore them.
  const attributePattern = /^(?:(?:AVERAGE-)?BANDWIDTH=[1-9]\d*|CODECS="avc1\.[0-9a-f]{6},mp4a\.40\.(?:[1-9]|[12][0-9]|30)"|FRAME-RATE=\d+(?:\.\d+)?|RESOLUTION=[1-9]\d*x[1-9]\d*)$/u;
  const attrs = lines.at(-2).slice("#EXT-X-STREAM-INF:".length).split(/,(?=[A-Z-]+=)/u);
  if (attrs.some(attribute => !attributePattern.test(attribute)) || !attrs.some(attribute => attribute.startsWith("BANDWIDTH="))) {
    throw invalidPlaylist();
  }
  const { variants } = parseHlsMaster(text, `/media/${masterName}`);
  if (variants.length !== 1 || variants[0].path !== mediaPath || !variants[0].codecs) throw invalidPlaylist();
  return text;
}

function durationOf(line) {
  const duration = Number(segmentDuration.exec(line)?.[1]);
  if (!Number.isFinite(duration) || duration <= 0) throw invalidPlaylist();
  return duration;
}

export function parseSapflowMedia(text) {
  text = text.replaceAll("\r\n", "\n");
  const rows = text.split("\n");
  const end = rows.at(-1) === "" ? rows.length - 1 : rows.length;
  const fields = new Map();
  if (rows[0] !== "#EXTM3U") throw invalidPlaylist();
  let i = 1;
  for (; i < end; i++) {
    const field = /^#EXT-X-(VERSION|TARGETDURATION|MEDIA-SEQUENCE|DISCONTINUITY-SEQUENCE):(\d+)$/u.exec(rows[i]);
    if (!field) break;
    if (fields.has(field[1])) throw invalidPlaylist();
    fields.set(field[1], { index: i, value: hlsInteger(field[2]) });
  }
  const sequence = fields.get("MEDIA-SEQUENCE");
  const discontinuity = fields.get("DISCONTINUITY-SEQUENCE");
  const targetDuration = fields.get("TARGETDURATION")?.value;
  if (!sequence || !discontinuity || !targetDuration) throw invalidPlaylist();

  const firstMap = /^#EXT-X-MAP:URI="([^"]+)"$/u.exec(rows[i++])?.[1];
  const prefix = initName.exec(firstMap)?.[1];
  if (!prefix) throw invalidPlaylist();
  const gapStart = i;
  while (rows[i] === "#EXT-X-GAP") {
    if ((i - gapStart) / 3 >= leadingGaps || rows[i + 2] !== "gap.mp4") throw invalidPlaylist();
    durationOf(rows[i + 1]);
    i += 3;
  }
  const gapRows = i - gapStart;
  const files = new Set([firstMap]), durations = [];
  for (; i < end; i++) {
    if (rows[i] === "#EXT-X-DISCONTINUITY") {
      i++;
      const map = /^#EXT-X-MAP:URI="([^"]+)"$/u.exec(rows[i])?.[1];
      if (map !== undefined) {
        if (initName.exec(map)?.[1] !== prefix) throw invalidPlaylist();
        files.add(map);
        i++;
      }
    }
    const date = programmeDateTime.exec(rows[i])?.[1];
    if (date !== undefined) {
      if (!Number.isFinite(Date.parse(date))) throw invalidPlaylist();
      i++;
    }
    durations.push(durationOf(rows[i++]));
    const segment = rows[i];
    if (segmentName.exec(segment)?.[1] !== prefix || files.has(segment)) throw invalidPlaylist();
    files.add(segment);
  }

  if (gapRows) {
    rows[sequence.index] = `#EXT-X-MEDIA-SEQUENCE:${hlsInteger(sequence.value + gapRows / 3)}`;
    rows.splice(gapStart, gapRows);
    text = rows.join("\n");
  }
  const { records } = parseHlsMedia(text, mediaPath, 0);
  const first = records[0], last = records.at(-1);
  return { text, files: [...files], prefix, targetDuration, firstSequence: first.sequence, lastSequence: last.sequence,
    firstDiscontinuity: discontinuity.value, lastDiscontinuity: hlsInteger(last.discontinuity),
    segments: records.map(({ sequence, discontinuity, path, map }, index) => ({ sequence, discontinuity, path,
      map: map.path, duration: durations[index] })) };
}

async function readSapflowObject(origin, name, { signal, maxBytes } = {}, { destination, playlist, reload } = {}) {
  // Recheck the target even if the caller subsequently mutated a validated URL.
  const base = typeof origin === "string" ? validateSapflowOrigin(origin) : origin;
  if (!(base instanceof URL) || base.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(base.hostname) ||
      !sourcePath.test(base.pathname) || base.username || base.password || base.href !== `${base.origin}${base.pathname}`) {
    throw invalidOrigin();
  }
  if (typeof name !== "string" || (name !== masterName && name !== mediaName && !initName.test(name) && !segmentName.test(name))) {
    throw new Error("Invalid Sapflow object name.");
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new Error("Invalid Sapflow response limit.");

  const url = new URL(`${base.pathname.replace(/\/$/u, "")}/${name}`, base);
  let timeoutMs = objectTimeoutMs;
  if (reload) {
    url.searchParams.set("_HLS_msn", String(hlsInteger(reload.msn)));
    if (!/^[a-f0-9]{12}$/u.test(reload.prefix)) throw invalidPlaylist();
    url.searchParams.set("sapflow_prefix", reload.prefix);
    timeoutMs = Math.min(maxReloadTimeoutMs, 3000 * hlsInteger(reload.targetDuration) + 500);
  }
  const timeout = AbortSignal.timeout(timeoutMs);
  const requestSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
  // No shared/proxy agent, redirects, decoding or alternate routes for this loopback read.
  const response = await new Promise((resolve, reject) => {
    get(url, { agent: false, signal: requestSignal, headers: { "accept-encoding": "identity" } }, resolve).once("error", reject);
  });
  try {
    if (response.statusCode === 404 || (reload && [409, 503].includes(response.statusCode))) return null;
    if (response.statusCode !== 200 || response.headers["content-range"] !== undefined ||
        ![undefined, "identity"].includes(response.headers["content-encoding"])) {
      throw new Error("Sapflow did not return a whole HTTP object.");
    }
    const contentLength = response.headers["content-length"];
    const expected = contentLength === undefined ? null : Number(contentLength);
    if (expected !== null && (!Number.isSafeInteger(expected) || expected <= 0 || expected > maxBytes)) {
      throw new Error("Invalid Sapflow response size.");
    }
    let length = 0;
    async function* checkedBody() {
      for await (const bytes of response) {
        length += bytes.length;
        if (length > maxBytes) throw new Error("Sapflow response exceeded its byte limit.");
        yield bytes;
      }
      if (!response.complete || length === 0 || (expected !== null && length !== expected)) {
        throw new Error("Sapflow returned an incomplete HTTP object.");
      }
    }
    if (destination) {
      await pipeline(checkedBody(), destination.createWriteStream(), { signal: requestSignal });
      return length;
    }
    const chunks = [];
    for await (const bytes of checkedBody()) chunks.push(bytes);
    const body = Buffer.concat(chunks, length);
    if (!playlist) return body;
    const encoded = response.headers[attachedMasterHeader];
    let attachedMaster;
    if (encoded !== undefined) {
      if (typeof encoded !== "string" || encoded.length > Math.ceil(maxAttachedMasterBytes * 4 / 3) ||
          !/^[A-Za-z0-9_-]+$/u.test(encoded)) {
        throw new Error("Invalid attached Sapflow master playlist.");
      }
      attachedMaster = Buffer.from(encoded, "base64url");
      if (!attachedMaster.length || attachedMaster.length > maxAttachedMasterBytes ||
          attachedMaster.toString("base64url") !== encoded) {
        throw new Error("Invalid attached Sapflow master playlist.");
      }
    }
    return { body, canBlockWhole: response.headers[wholeReloadHeader] === "1", attachedMaster };
  } finally {
    if (!response.readableEnded) response.destroy();
  }
}

export function readSapflowFile(origin, name, options) {
  return readSapflowObject(origin, name, options);
}

export function readSapflowPlaylist(origin, options, reload) {
  return readSapflowObject(origin, mediaName, options, { playlist: true, reload });
}

export function writeSapflowFile(origin, name, destination, options) {
  return readSapflowObject(origin, name, options, { destination });
}
