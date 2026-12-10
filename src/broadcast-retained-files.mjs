const clock = () => performance.now();
const validHold = (holdMs) => Number.isSafeInteger(holdMs) && holdMs > 0;

// The caller holds the writer lease, loads a bounded private file and
// atomically saves the checkpoint. The visible playlists are authoritative
// about which assets are still listed after a restart.
export async function createBroadcastRetainedFiles({ load, save, isAssetName, maxEntries, now = clock }) {
  const raw = await load();
  const saved = raw === null ? { v: 1, files: [] } : JSON.parse(raw);
  if (saved?.v !== 1 || !Array.isArray(saved.files) || saved.files.length > maxEntries) throw new Error("Invalid broadcast media checkpoint.");
  let entries = new Map();
  for (const file of saved.files) {
    if (!Array.isArray(file) || file.length !== 2) throw new Error("Invalid broadcast media checkpoint.");
    const [name, holdMs] = file;
    if (typeof name !== "string" || !isAssetName(name) || !validHold(holdMs) || entries.has(name)) {
      throw new Error("Invalid broadcast media checkpoint.");
    }
    entries.set(name, { holdMs, expiresAt: null });
  }

  return {
    // Save both sides of the transition before any public playlist rename.
    // Files remain protected if a later step fails or the process restarts.
    async beforePublish(assets) {
      const at = now(), next = new Map();
      for (const [name, entry] of entries) {
        if (entry.expiresAt === null || entry.expiresAt > at) next.set(name, entry);
      }
      for (const [name, holdMs] of assets) {
        if (typeof name !== "string" || !isAssetName(name) || !validHold(holdMs)) throw new Error("Invalid broadcast media retention entry.");
        next.set(name, { holdMs: Math.max(holdMs, next.get(name)?.holdMs ?? 0), expiresAt: null });
      }
      if (next.size > maxEntries) throw new Error("Broadcast media retention capacity reached.");
      const files = [...next].map(([name, entry]) => [name, entry.holdMs]);
      await save(JSON.stringify({ v: 1, files }) + "\n");
      entries = next;
    },

    // Observe the actual playlist names after the rename(s) or at startup.
    // A checkpoint restored in a new process starts a fresh full grace for
    // each absent recorded file, independent of wall clock and crash timing.
    observePublished(names) {
      const live = new Set(names), at = now();
      for (const name of live) {
        if (!entries.has(name)) throw new Error("Published broadcast media is missing its checkpoint.");
      }
      for (const [name, entry] of entries) {
        if (live.has(name)) entry.expiresAt = null;
        else if (entry.expiresAt === null) entry.expiresAt = at + entry.holdMs;
      }
    },

    mayRemove(name) {
      const entry = entries.get(name);
      return !entry || (entry.expiresAt !== null && entry.expiresAt <= now());
    },

    *protectedNames() {
      const at = now();
      for (const [name, entry] of entries) {
        if (entry.expiresAt === null || entry.expiresAt > at) yield name;
      }
    },
  };
}
