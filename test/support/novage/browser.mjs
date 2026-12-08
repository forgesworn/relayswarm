import { HlsJsP2PEngine } from "p2p-media-loader-hlsjs";

export function createNovageHls(Hls, config) {
  const { tracker, upload, objects } = window.playbackQualificationNovageConfig;
  const engine = new HlsJsP2PEngine({ core: {
    announceTrackers: [tracker], rtcConfig: { iceServers: [] }, isP2PUploadDisabled: !upload,
    async validateP2PSegment(url, range, data) {
      const { origin, pathname, search, hash } = new URL(url, location.href);
      const object = objects[pathname];
      if (origin !== location.origin || range || search || hash || !object || data.byteLength !== object[1]) return false;
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data)).toHex();
      if (digest !== object[2]) return false;
      validated.push({ id: object[0], epochMs: performance.timeOrigin + performance.now() });
      return true;
    },
  } });
  const validated = [];
  let downloadedBytes = 0, queuedUploadBytes = 0, peerConnects = 0;
  engine.addEventListener("onChunkDownloaded", (bytes, source) => { if (source === "p2p") downloadedBytes += bytes; });
  engine.addEventListener("onChunkUploaded", bytes => { queuedUploadBytes += bytes; });
  engine.addEventListener("onPeerConnect", () => { peerConnects++; });
  const hls = new Hls({ ...config, ...engine.getConfigForHlsJs() });
  engine.bindHls(hls);
  window.playbackQualificationNovage = {
    snapshot: () => ({ upload, downloadedBytes, queuedUploadBytes, peerConnects, validated }),
    stop: () => { hls.destroy(); },
  };
  return hls;
}
