import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

async function bounded(operation, timeoutMs, label) {
  let timer;
  try {
    return await Promise.race([operation, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " exceeded its watchdog")), timeoutMs);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

// The optional, persistent native helper binds its own UDP loopback listener.
// Process startup and JSON IPC are excluded from the helper's measurements.
export async function openQuicObjectBenchmark(executablePath) {
  const child = spawn(executablePath, [], { stdio: ["pipe", "pipe", "pipe"] });
  let diagnostics = "";
  let spawnError;
  let closing;
  child.on("error", error => { spawnError = error; });
  child.stdin.on("error", () => {}); // Early exit is reported on the response path.
  child.stderr.setEncoding("utf8").on("data", chunk => { diagnostics = (diagnostics + chunk).slice(-4096); });
  const exited = new Promise(resolve => child.once("close", (code, signal) => resolve({ code, signal })));
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  async function read(timeoutMs, label) {
    const line = await bounded(lines.next(), timeoutMs, label);
    if (line.done) {
      const { code, signal } = await bounded(exited, 1_000, "QUIC helper exit");
      throw new Error("QUIC helper exited before " + label + " (" + (signal ?? code) + "). " +
        (spawnError?.message ?? diagnostics.trim()));
    }
    return JSON.parse(line.value);
  }

  function close() {
    return closing ??= (async () => {
      child.stdin.end();
      try {
        const { code, signal } = await bounded(exited, 3_000, "QUIC helper shutdown");
        assert.equal(code, 0, "QUIC helper shut down with " + (signal ?? code) + ". " + diagnostics.trim());
      } catch (error) {
        child.kill("SIGKILL");
        await bounded(exited, 1_000, "QUIC helper forced exit");
        throw error;
      }
    })();
  }

  try {
    const { version, goVersion } = await read(5_000, "startup");
    assert.equal(version, "v0.66.0", "Use the pinned RelaySwarm QUIC helper.");
    assert.match(goVersion, /^go\d+\.\d+(\.\d+)?$/u, "QUIC helper must report its Go version.");
    return { version, goVersion, close, async sample(bytesLength, sha256, deadlineMs) {
      child.stdin.write(JSON.stringify({ bytesLength, sha256, deadlineMs }) + "\n");
      const sample = await read(deadlineMs + 15_000, "object sample");
      assert(Number.isFinite(sample.readyMs) && sample.readyMs >= 0);
      assert(Number.isFinite(sample.requestMs) && sample.requestMs >= 0);
      assert.equal(typeof sample.deadlineMet, "boolean");
      return sample;
    } };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
