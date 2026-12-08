#!/usr/bin/env node
// Compare warmed HTTP/2 and WebTransport origin delivery in Chrome.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { cpus, totalmem } from "node:os";
import { resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import { chromium } from "playwright-core";
import { openWebTransportObjectBenchmark } from "./bench-loopback-quic.mjs";

const run = promisify(execFile);
const { values } = parseArgs({ options: {
  chrome: { type: "string", default: process.env.CHROME_PATH },
  "webtransport-binary": { type: "string" },
  receivers: { type: "string", default: "4" },
  rounds: { type: "string", default: "12" },
  "interval-ms": { type: "string", default: "2000" },
  "deadline-ms": { type: "string", default: "1500" },
  "webtransport-first": { type: "boolean" },
} });

function integer(option, min, max) {
  const value = Number(values[option]);
  assert(Number.isSafeInteger(value) && value >= min && value <= max, `--${option} must be an integer in ${min}–${max}`);
  return value;
}

assert(["darwin", "linux"].includes(process.platform), "The origin CPU comparison requires macOS or Linux.");
assert(values["webtransport-binary"], "Specify the pinned loopback Go executable with --webtransport-binary.");
const receivers = integer("receivers", 1, 8);
const rounds = integer("rounds", 2, 24);
const intervalMs = integer("interval-ms", 500, 2_500);
const deadlineMs = integer("deadline-ms", 1, intervalMs - 100);
const size = 6 * 1024 * 1024;
const fixtureBytes = Uint8Array.from({ length: size }, (_, index) => (index * 31 + 7) & 255);
const sha256 = createHash("sha256").update(fixtureBytes).digest("hex");
const linuxTicksPerSecond = process.platform === "linux" ? Number((await run("getconf", ["CLK_TCK"], { timeout: 2_000 })).stdout) : null;
assert(linuxTicksPerSecond === null || Number.isInteger(linuxTicksPerSecond) && linuxTicksPerSecond > 0);

async function bounded(operation, milliseconds, name) {
  let timeout;
  try {
    return await Promise.race([operation, new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error(name + " exceeded its watchdog")), milliseconds);
    })]);
  } finally {
    clearTimeout(timeout);
  }
}

async function browserPage(browser, origin) {
  const page = await browser.newPage(); // One fresh context per viewer.
  await page.goto(origin, { timeout: 10_000 });
  await page.waitForFunction(() => window.originBenchmark !== undefined, undefined, { timeout: 5_000 });
  return page;
}

async function goCpuClock(pid) {
  if (linuxTicksPerSecond !== null) {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    // The split starts at field 3, after the parenthesised process name.
    const user = Number(fields[11]), system = Number(fields[12]);
    assert([user, system].every(ticks => Number.isSafeInteger(ticks) && ticks >= 0));
    return (user + system) / linuxTicksPerSecond;
  }
  const { stdout } = await run("ps", ["-p", String(pid), "-o", "cputime="], { timeout: 2_000 });
  const clock = stdout.trim();
  assert.match(clock, /^(?:\d+:){1,2}\d+(?:\.\d+)?$/u, "The loopback Go process CPU clock was unavailable.");
  return clock.split(":").reduce((seconds, part) => seconds * 60 + Number(part), 0);
}

async function cpuSnapshot(cdp, serverPid) {
  const [{ processInfo }, goCpuSeconds] = await Promise.all([cdp.send("SystemInfo.getProcessInfo"), goCpuClock(serverPid)]);
  assert(processInfo.some(row => row.type === "browser") && processInfo.some(row => row.type === "renderer"));
  assert(processInfo.every(row => Number.isFinite(row.cpuTime) && row.cpuTime >= 0));
  return { goCpuSeconds, chrome: new Map(processInfo.map(row => [row.id, row.cpuTime])), at: performance.now() };
}

function resources(before, after) {
  const stable = before.chrome.size === after.chrome.size && [...before.chrome].every(([pid, cpu]) => after.chrome.get(pid) >= cpu);
  const chromeCpuSeconds = stable ? [...after.chrome].reduce((sum, [pid, cpu]) => sum + cpu - before.chrome.get(pid), 0) : null;
  assert(after.goCpuSeconds >= before.goCpuSeconds);
  return { elapsedMs: after.at - before.at, goCpuSeconds: after.goCpuSeconds - before.goCpuSeconds,
    chromeCpuSeconds, chromeProcessCount: { before: before.chrome.size, after: after.chrome.size }, stableChromeProcesses: stable };
}

function chromeArgs(spki) {
  return spki ? ["--ignore-certificate-errors-spki-list=" + spki] : [];
}

async function checkCertificates(origin, endpoint) {
  // A wrong HTTP/2 SPKI and a wrong WebTransport leaf hash must each fail
  // without changing the system trust store or using a global error override.
  const wrongSpki = Buffer.alloc(32).toString("base64");
  assert.notEqual(wrongSpki, endpoint.certSpkiSha256);
  const browser = await chromium.launch({ executablePath: values.chrome, headless: true, timeout: 10_000, args: chromeArgs(wrongSpki) });
  try {
    const page = await browserPage(browser, origin);
    const rejected = page.waitForEvent("requestfailed", { predicate: request => request.url() === endpoint.httpsUrl + "?size=0", timeout: 5_000 });
    const fetchFailed = page.evaluate(options => window.originBenchmark.setup(options), { mode: "http2", endpoint });
    const [result, request] = await Promise.all([fetchFailed.then(() => false, () => true), rejected]);
    assert(result && /^net::ERR_CERT_/u.test(request.failure()?.errorText ?? ""), "HTTP/2 did not reject the wrong SPKI for a certificate error.");
    const wrongHash = (endpoint.certSha256.startsWith("0") ? "1" : "0") + endpoint.certSha256.slice(1);
    const accepted = await bounded(page.evaluate(options => window.originBenchmark.setup(options), { mode: "webTransport",
      endpoint: { ...endpoint, certSha256: wrongHash } }).then(() => true, () => false), 5_000, "WebTransport wrong-pin check");
    assert(!accepted, "Chrome accepted a wrong WebTransport certificate hash.");
  } finally {
    await browser.close();
  }
}

async function runArm(mode, origin, helper) {
  const browser = await chromium.launch({ executablePath: values.chrome, headless: true, timeout: 10_000,
    args: chromeArgs(mode === "http2" ? helper.endpoint.certSpkiSha256 : undefined) });
  try {
    const cdp = await browser.newBrowserCDPSession();
    const pages = await Promise.all(Array.from({ length: receivers }, () => browserPage(browser, origin)));
    const connections = await bounded(Promise.all(pages.map(page => page.evaluate(options => window.originBenchmark.setup(options),
      { mode, endpoint: helper.endpoint }))), 10_000, mode + " readiness");
    if (mode === "http2") assert.equal(new Set(connections).size, receivers, "HTTP/2 receivers shared a connection.");
    function requestAll(at, cutoff) {
      return bounded(Promise.all(pages.map(page => page.evaluate(options => window.originBenchmark.sample(options),
        { size, sha256, at, deadlineMs: cutoff }))), cutoff + 4_000, mode + " object round");
    }
    const warm = await requestAll(Date.now() + 100, 4_000);
    assert(warm.every(row => row.verifiedBytes === size), "Every receiver must verify a warmup object.");
    const idleStart = await cpuSnapshot(cdp, helper.pid);
    await pause(2_000);
    const timedStart = await cpuSnapshot(cdp, helper.pid);
    const schedule = Date.now() + 150;
    const results = [];
    for (let index = 0; index < rounds; index++) {
      const at = schedule + index * intervalMs;
      await pause(Math.max(0, at - Date.now() - 125));
      results.push(await requestAll(at, deadlineMs));
    }
    await pause(Math.max(0, schedule + rounds * intervalMs - Date.now()));
    const timedEnd = await cpuSnapshot(cdp, helper.pid);
    await bounded(Promise.all(pages.map(page => page.evaluate(() => window.originBenchmark.close()))), 5_000, mode + " session shutdown");
    const rows = results.flat();
    const credited = rows.filter(row => row.verifiedBytes === size);
    const sorted = credited.map(row => row.completionMs).sort((a, b) => a - b);
    const verifiedBytes = credited.length * size;
    const timed = resources(timedStart, timedEnd);
    const gib = verifiedBytes / (1024 ** 3);
    const totalCpu = timed.chromeCpuSeconds === null ? null : timed.goCpuSeconds + timed.chromeCpuSeconds;
    return { mode, chromeVersion: browser.version(), idle: resources(idleStart, timedStart), timed,
      summary: { objects: rows.length, missedDeadlines: rows.length - credited.length, verifiedBytes,
        p90CompletionMs: sorted[Math.ceil(sorted.length * 0.9) - 1] ?? null,
        maxLaunchOffsetMs: Math.max(...rows.map(row => row.launchOffsetMs)),
        goCpuSecondsPerVerifiedGiB: gib ? timed.goCpuSeconds / gib : null,
        chromeAndGoCpuSecondsPerVerifiedGiB: gib && totalCpu !== null ? totalCpu / gib : null }, rounds: results };
  } finally {
    await browser.close();
  }
}

const pageSource = await readFile(new URL("./bench-loopback-origin-page.mjs", import.meta.url));
const fixture = createServer((request, response) => {
  if (request.url === "/") response.writeHead(200, { "content-type": "text/html" }).end('<!doctype html><script type="module" src="/fixture.mjs"></script>');
  else if (request.url === "/fixture.mjs") response.writeHead(200, { "content-type": "text/javascript" }).end(pageSource);
  else response.writeHead(404).end();
});
let helper, receipt;
try {
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  const origin = `http://127.0.0.1:${fixture.address().port}`;
  helper = await openWebTransportObjectBenchmark(resolve(values["webtransport-binary"]), origin, { originComparison: true });
  await checkCertificates(origin, helper.endpoint);
  const modes = values["webtransport-first"] ? ["webTransport", "http2"] : ["http2", "webTransport"];
  const arms = [];
  for (const mode of modes) arms.push(await runArm(mode, origin, helper));
  assert.equal(arms[0].chromeVersion, arms[1].chromeVersion);
  receipt = { node: process.version, chrome: arms[0].chromeVersion, go: helper.goVersion,
    webTransportGo: helper.webTransportVersion, quicGo: helper.quicGoVersion,
    host: { platform: process.platform, arch: process.arch, cpu: cpus()[0].model, cores: cpus().length, memoryBytes: totalmem() },
    goCpuClockResolutionSeconds: linuxTicksPerSecond === null ? 0.01 : 1 / linuxTicksPerSecond,
    receivers, rounds, intervalMs, deadlineMs, size, sha256, wrongHttp2SpkiRejected: true, wrongWebTransportHashRejected: true, arms };
} finally {
  try { await helper?.close(); }
  finally {
    if (fixture.listening) {
      const closed = new Promise((resolve, reject) => fixture.close(error => error ? reject(error) : resolve()));
      fixture.closeAllConnections();
      await closed;
    }
  }
}
console.log(JSON.stringify(receipt, null, 2));
