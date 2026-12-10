import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";

function candidates({ mediaCatalogues, playlists }) {
  const result = new Map();
  if (![...mediaCatalogues.values()].some((media) => media.completeLive && !media.keys.size)) return result;
  function add(path, id, holdMs) {
    if (!holdMs || playlists.has(path) || !Number.isFinite(holdMs)) {
      result.set(path, null);
      return;
    }
    const prior = result.get(path);
    if (prior === null || (prior && prior.id !== id)) result.set(path, null);
    else result.set(path, { id, holdMs: Math.max(prior?.holdMs ?? 0, holdMs) });
  }

  for (const media of mediaCatalogues.values()) {
    const complete = media.completeLive && !media.keys.size;
    const windowMs = complete ? media.records.reduce((total, record) => total + record.duration * 1000, 0) : 0;
    for (const record of media.records) {
      const holdMs = complete && record.rangeEnd === null && (!record.map || record.map.rangeEnd === null)
        ? windowMs + record.duration * 1000 : 0;
      add(record.path, JSON.stringify([record.playlist, record.sequence, record.discontinuity]), holdMs);
      if (record.map) add(record.map.path, "map", holdMs);
    }
  }
  return result;
}

// HTTP availability for clear, complete files. Current signing and other
// playlist authorisation do not depend on this bounded cache of file identities.
export function createLiveMediaRetention({ localFile, stamp, maxEntries, now = () => performance.now() }) {
  const retired = new Map();
  let listed = new Map();

  async function identify(path) {
    try {
      const info = await stat(await localFile(path), { bigint: true });
      return info.isFile() && info.size > 0 ? stamp(info) : null;
    } catch {
      return null;
    }
  }

  return {
    async observe(catalogue) {
      const { assets, keys } = catalogue;
      const next = candidates(catalogue);
      const unchecked = [];
      for (const [path, candidate] of next) {
        const prior = listed.get(path);
        if (!candidate || keys.has(path) || prior === null || (prior && prior.id !== candidate.id)) {
          next.set(path, null);
        } else if (prior?.version) {
          next.set(path, { ...prior, holdMs: Math.max(prior.holdMs, candidate.holdMs) });
        } else {
          unchecked.push([path, { ...candidate, holdMs: Math.max(prior?.holdMs ?? 0, candidate.holdMs) }]);
        }
      }
      // Probe only new or previously absent files on a catalogue change.
      for (let start = 0; start < unchecked.length; start += 8) {
        await Promise.all(unchecked.slice(start, start + 8).map(async ([path, candidate]) => {
          next.set(path, { ...candidate, version: await identify(path) });
        }));
      }
      const at = now();
      for (const [path, lease] of retired) {
        if (lease.expiresAt <= at || assets.has(path) || keys.has(path)) retired.delete(path);
      }
      for (const [path, prior] of listed) {
        if (prior?.version && !assets.has(path) && !keys.has(path)) {
          retired.set(path, { version: prior.version, expiresAt: at + prior.holdMs });
        }
      }
      while (retired.size > maxEntries) retired.delete(retired.keys().next().value);
      listed = next;
    },
    has(path) {
      return (retired.get(path)?.expiresAt ?? 0) > now();
    },
    async open(path) {
      const lease = retired.get(path);
      if (!lease || lease.expiresAt <= now()) return null;
      let handle;
      try {
        handle = await open(await localFile(path), constants.O_RDONLY | constants.O_NONBLOCK);
        const info = await handle.stat({ bigint: true });
        if (retired.get(path) === lease && lease.expiresAt > now() && info.isFile() && stamp(info) === lease.version) {
          const match = handle;
          handle = null;
          return match;
        }
      } catch {
        // The writer may already have removed or replaced the file.
      } finally {
        await handle?.close();
      }
      return null;
    },
  };
}
