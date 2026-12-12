import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, rename, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

const generationName = /^run-\d+-[a-f0-9]{12}$/u;
const segmentName = /^segment-\d{1,19}\.ts$/u;
const temporaryName = /^\.segment-\d{1,19}\.ts\.[a-f0-9]{16}\.spool-tmp$/u;
const levels = ["low", "high"];
const stat = (path) => lstat(path, { bigint: true }).catch((error) => {
  if (error.code === "ENOENT") return null;
  throw error;
});
const stamp = ({ dev, ino, size, mtimeNs, ctimeNs }) => [dev, ino, size, mtimeNs, ctimeNs].join(":");
const independentFile = (file) => file?.isFile() && file.nlink === 1n;
const remove = (path) => unlink(path).catch((error) => {
  if (error.code !== "ENOENT") throw error;
});

export function broadcastMediaAssetName(name) {
  if (typeof name !== "string") return false;
  const parts = name.split("/");
  return parts.length === 3 && generationName.test(parts[0]) && levels.includes(parts[1]) && segmentName.test(parts[2]);
}

async function copySealedFile(source, target, expected) {
  const temporary = join(dirname(target), `.${basename(target)}.${randomBytes(8).toString("hex")}.spool-tmp`);
  const expectedStamp = stamp(expected);
  let created = false;
  const unchanged = (file) => independentFile(file) && stamp(file) === expectedStamp;
  const changed = () => new Error("Encoder media asset changed during publication.");
  try {
    const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!unchanged(await input.stat({ bigint: true }))) throw changed();
      const output = await open(temporary, "wx", 0o600);
      created = true;
      try {
        let remaining = Number(expected.size);
        const buffer = Buffer.allocUnsafe(Math.min(remaining, 128 * 1024));
        while (remaining > 0) {
          const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.length, remaining), null);
          if (!bytesRead) throw changed();
          await output.writeFile(buffer.subarray(0, bytesRead));
          remaining -= bytesRead;
        }
      } finally {
        await output.close();
      }
      if (!unchanged(await input.stat({ bigint: true })) || !unchanged(await stat(source))) throw changed();
    } finally {
      await input.close();
    }
    return temporary;
  } catch (error) {
    if (created) await remove(temporary);
    throw error;
  }
}

// The caller holds the exclusive broadcaster lease and serialises publication
// and pruning. The encoder writes only in .encoder, never to these public files.
export async function createBroadcastMediaSpool({ root, maxFiles, maxBytes, mayRemove }) {
  if (!Number.isSafeInteger(maxFiles) || maxFiles < 1 || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || typeof mayRemove !== "function") {
    throw new Error("Invalid broadcast media spool limits.");
  }
  if (!(await stat(root))?.isDirectory()) throw new Error("Invalid broadcast media spool directory.");
  const limitBytes = BigInt(maxBytes), files = new Map();
  let bytes = 0n;
  const remember = (name, file) => {
    files.set(name, file);
    bytes += file.size;
  };
  const forget = (name) => {
    bytes -= files.get(name).size;
    files.delete(name);
  };
  async function encoderDirectory(entry) {
    const directory = join(root, entry);
    if (!(await stat(directory))?.isDirectory()) return null;
    const encoder = join(directory, ".encoder");
    return (await stat(encoder))?.isDirectory() ? encoder : null;
  }
  for (const entry of await readdir(root)) {
    if (!generationName.test(entry) || !await encoderDirectory(entry)) continue;
    for (const level of levels) {
      const directory = join(root, entry, level);
      if (!(await stat(directory))?.isDirectory()) continue;
      for (const filename of await readdir(directory)) {
        if (!segmentName.test(filename) && !temporaryName.test(filename)) continue;
        const path = join(directory, filename), file = await stat(path);
        if (!independentFile(file)) continue;
        if (temporaryName.test(filename)) await remove(path);
        else remember(`${entry}/${level}/${filename}`, file);
      }
    }
  }

  async function reapFile(name, known) {
    const [entry, level] = name.split("/");
    if (!await encoderDirectory(entry) || !(await stat(join(root, entry, level)))?.isDirectory()) {
      throw new Error("Invalid broadcast media spool generation.");
    }
    const target = join(root, name), current = await stat(target);
    if (current && (!independentFile(current) || stamp(current) !== stamp(known))) {
      throw new Error("Broadcast media copy changed after publication.");
    }
    if (current) await remove(target);
    forget(name);
  }

  return {
    async materialise(names) {
      const candidates = new Set();
      for (const name of names) {
        if (!broadcastMediaAssetName(name)) throw new Error("Invalid broadcast media asset name.");
        candidates.add(name);
        if (candidates.size > maxFiles) throw new Error("Broadcast media spool capacity reached.");
      }
      const pending = [];
      let pendingBytes = 0n;
      for (const name of candidates) {
        const [entry, level, basename] = name.split("/");
        const encoder = await encoderDirectory(entry), directory = join(root, entry, level);
        if (!encoder || !(await stat(directory))?.isDirectory()) throw new Error("Invalid broadcast media spool generation.");
        const target = join(directory, basename), current = await stat(target), known = files.get(name);
        if (known) {
          if (!independentFile(current) || current.size === 0n || stamp(current) !== stamp(known)) throw new Error("Broadcast media copy changed after publication.");
          continue;
        }
        if (current) throw new Error("Broadcast media copy already exists.");
        const sourceLevel = join(encoder, level);
        if (!(await stat(sourceLevel))?.isDirectory()) throw new Error("Invalid encoder media directory.");
        const source = join(sourceLevel, basename), expected = await stat(source);
        if (!independentFile(expected) || expected.size === 0n) throw new Error("Encoder media asset is missing or unsafe.");
        pendingBytes += expected.size;
        if (pendingBytes > limitBytes) throw new Error("Broadcast media spool capacity reached.");
        pending.push({ name, source, target, expected });
      }

      const fits = () => files.size + pending.length <= maxFiles && bytes + pendingBytes <= limitBytes;
      for (const [name, known] of files) {
        if (fits()) break;
        if (!candidates.has(name) && mayRemove(name)) await reapFile(name, known);
      }
      if (!fits()) throw new Error("Broadcast media spool capacity reached.");

      try {
        for (const file of pending) file.temporary = await copySealedFile(file.source, file.target, file.expected);
        for (const file of pending) {
          if (await stat(file.target)) throw new Error("Broadcast media copy already exists.");
          await rename(file.temporary, file.target);
          remember(file.name, await stat(file.target));
        }
      } finally {
        await Promise.all(pending.filter((file) => file.temporary).map((file) => remove(file.temporary)));
      }
    },

    async reap() {
      for (const [name, known] of files) if (mayRemove(name)) await reapFile(name, known);
    },

    forgetGeneration(entry) {
      if (typeof entry !== "string" || !generationName.test(entry)) throw new Error("Invalid broadcast media spool generation.");
      for (const name of files.keys()) if (name.startsWith(`${entry}/`)) forget(name);
    },
  };
}
