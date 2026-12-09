import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, open, realpath, stat } from "node:fs/promises";
import { delimiter, resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

async function resolveFfmpeg(explicitPath) {
  if (explicitPath === "") throw new Error("--ffmpeg requires a nonempty executable path.");
  const candidates = explicitPath === undefined
    ? (process.env.PATH ?? "/usr/bin:/bin").split(delimiter).map((directory) => resolve(directory, "ffmpeg"))
    : [resolve(explicitPath)];
  for (const candidate of candidates) {
    try {
      if (!(await stat(candidate)).isFile()) continue;
      await access(candidate, constants.X_OK);
      return await realpath(candidate);
    } catch (error) {
      if (explicitPath !== undefined) throw new Error(`Cannot use --ffmpeg path: ${error.message}`);
    }
  }
  throw new Error(explicitPath === undefined ? "No executable FFmpeg found on PATH." : "--ffmpeg must name a regular executable file.");
}

export function sameExecutableFile(actual, expected) {
  return Boolean(actual?.isFile() && actual.dev === expected.dev && actual.ino === expected.ino && actual.size === expected.size
    && actual.mtimeNs === expected.mtimeNs && actual.ctimeNs === expected.ctimeNs);
}

export async function fingerprintFixtureExecutable(path, { signal } = {}) {
  await access(path, constants.X_OK);
  const hash = createHash("sha256");
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let fileIdentity;
  try {
    fileIdentity = await handle.stat({ bigint: true });
    if (!fileIdentity.isFile()) throw new Error("Selected executable must be a regular file.");
    for await (const bytes of handle.createReadStream({ autoClose: false, signal })) hash.update(bytes);
  } finally { await handle.close(); }
  if (!sameExecutableFile(await lstat(path, { bigint: true }), fileIdentity)) throw new Error("Executable changed during hashing.");
  return { path, fileIdentity, sha256: hash.digest("hex") };
}

export async function selectFixtureFfmpeg(explicitPath, { signal } = {}) {
  const path = await resolveFfmpeg(explicitPath);
  const { fileIdentity, sha256 } = await fingerprintFixtureExecutable(path, { signal });
  const { stdout } = await exec(path, ["-version"], { signal, timeout: 5000, maxBuffer: 32768, killSignal: "SIGKILL" });
  const ffmpegVersion = stdout.split(/\r?\n/u, 1)[0];
  if (!/^ffmpeg version \S/u.test(ffmpegVersion)) throw new Error("Selected FFmpeg did not report its version.");
  if (!sameExecutableFile(await lstat(path, { bigint: true }), fileIdentity)) throw new Error("Selected FFmpeg changed during identification.");
  return { path, fileIdentity, provenance: { ffmpegBinarySha256: sha256, ffmpegVersion } };
}
