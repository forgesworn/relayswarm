// A local, self-contained comparison. Render validated aggregates only.
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { reportFieldCost } from "./field-cost-report.mjs";

const number = value => value.toLocaleString("en-GB");
const bytes = value => number(value) + " B";
const seconds = ms => (ms / 1000).toFixed(2) + " s";

export function fieldDashboard(receipt, plan) {
  if (!plan) throw new TypeError("A separate room plan is required");
  const report = reportFieldCost(receipt, plan);
  const { roomCoverage, providerEgress, incrementalCost } = report;
  const { origin, turn, signalling } = providerEgress.perBoundary;
  const total = providerEgress.totalBytes;
  const price = value => incrementalCost.currency + " " + (value / 1e6).toFixed(6);
  const row = (label, values, format) => {
    if (values?.includedIn) return '<tr><th scope="row">' + label + '</th><td colspan="3">Included in origin</td></tr>';
    if (!values) return '<tr><th scope="row">' + label + '</th><td colspan="3">Unassessed</td></tr>';
    const { originOnly, peerFirst, delta } = values;
    const change = delta > 0 ? "more" : delta < 0 ? "less" : "same";
    return '<tr><th scope="row">' + label + '</th><td>' + format(originOnly) + '</td><td>' + format(peerFirst) +
      '</td><td class="' + change + '">' + (delta > 0 ? "+" : "") + format(delta) + '</td></tr>';
  };
  const cards = [
    ["Origin traffic", origin], ["Total provider traffic", total],
    ["Cost per viewer hour", incrementalCost.estimatedMicrosPerViewerHour],
  ].map(([label, pair], index) => {
    const change = pair?.delta;
    const format = index === 2 ? price : bytes;
    return '<section><h2>' + label + '</h2><strong>' + (change === undefined ? "Unassessed" :
      change === 0 ? "No change" : format(Math.abs(change)) + (change < 0 ? " less" : " more")) + '</strong></section>';
  }).join("");
  const highestLag = arm => receipt.windows[arm].viewers.reduce((max, v) => Math.max(max, v.liveLagP95Ms), 0);
  const baselineLag = highestLag("originOnly"), peerLag = highestLag("peerFirst");
  const phases = roomCoverage.matchedPhases ? number(roomCoverage.matchedPhases) + " planned rendition phases verified in both windows." :
    "No separate rendition phases supplied.";
  return `<!doctype html>
<html lang="en-GB"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>RelaySwarm · Delivery comparison</title>
<style>
*{box-sizing:border-box} body{margin:0;background:#10171a;color:#edf3ef;font:16px/1.5 system-ui,sans-serif;font-variant-numeric:tabular-nums}
main{max-width:1080px;margin:auto;padding:clamp(16px,4vw,52px)} header{color:#a5e6c1;letter-spacing:.08em;font-weight:650}
h1{font-size:clamp(1.8rem,5vw,3.6rem);line-height:1.1;letter-spacing:-.04em;margin:14px 0}
p,small,h2{color:#c1d2cb}h2{font-size:.96rem;font-weight:500;margin:0 0 8px}
article{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(240px,100%),1fr));gap:12px;margin:32px 0}
section{padding:22px;background:#19292a;border:1px solid #38504a;border-radius:12px;overflow-wrap:anywhere}
strong{font-size:1.4rem}div{overflow:auto}table{border-collapse:collapse;width:100%}caption{text-align:left;font-weight:700;font-size:1.2rem;margin-bottom:12px}
th,td{text-align:right;border-bottom:1px solid #37504a;padding:13px 9px;white-space:nowrap}th:first-child{text-align:left}
thead{color:#c0cdc7;font-size:.88rem}tbody th{font-weight:500}.less{color:#a5e6c1}.more{color:#ffca90}footer{margin-top:24px}
</style></head><body><main><header>RELAYSWARM / OPERATOR REPORT</header>
<h1>Delivery comparison</h1>
<p>${roomCoverage.viewerCount} viewers · ${seconds(roomCoverage.durationMs)} per window · ${receipt.quality.width} × ${receipt.quality.height} target · build ${report.revision.slice(0, 12)}</p>
<article>${cards}</article>
<div role="region" aria-label="Delivery totals" tabindex="0"><table>
<caption>Matched playback windows</caption><thead><tr><th scope="col">Measure</th><th scope="col">Origin only</th><th scope="col">Peer first</th><th scope="col">Change</th></tr></thead>
<tbody>${row("Origin", origin, bytes)}${row("TURN", turn, bytes)}${row("Signalling", signalling, bytes)}${row("Total provider traffic", total, bytes)}
${row("Estimated traffic cost", incrementalCost.estimatedMicros, price)}${row("Cost per viewer hour", incrementalCost.estimatedMicrosPerViewerHour, price)}
${row("Highest viewer p95 live lag", { originOnly: baselineLag, peerFirst: peerLag, delta: peerLag - baselineLag }, seconds)}</tbody></table></div>
<p>${phases} Changes compare peer first with origin only.</p>
<footer><small>Traffic uses operator-supplied provider counters. Cost estimates apply the supplied tariffs.
Missing counters leave totals unassessed. Missing tariffs leave costs unassessed. Viewer uploads are outside these provider totals.</small></footer>
</main></body></html>\n`;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [source, plan, output, ...extra] = process.argv.slice(2);
  if (!source || !plan || !output || extra.length) throw new Error("Usage: npm run field:dashboard -- receipt.json plan.json report.html");
  const read = async path => JSON.parse(await readFile(path, "utf8"));
  const html = fieldDashboard(await read(source), await read(plan));
  await writeFile(output, html, { flag: "wx", mode: 0o600 });
}
