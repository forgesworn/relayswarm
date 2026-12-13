// Each completed HTTP range from the loader covers complete signed pieces.
// Count distinct offsets once, even after retries. These are media body
// observations. Aborted requests may have additional bytes on the wire.
export function rangeTraffic() {
  return { adaptiveTransfers: 0, delivered: 0, objectBytes: 0, originBodyBytes: 0, peerCreditBytes: 0,
    overlapBytes: 0, repeatedHttpBytes: 0, cancelledRanges: 0, directPeerBytes: 0, relayPeerBytes: 0, unknownPeerBytes: 0 };
}

export function observeRangeTraffic(total, { size, pieceSize, pieces }) {
  const seen = new Uint8Array(pieces.length);
  let distinct = 0, received = 0;
  return {
    range({ start, end }, outcome) {
      if (outcome === "abort") total.cancelledRanges++;
      if (outcome !== "payload") return;
      for (let index = start; index < end; index++) {
        const bytes = Math.min(pieceSize, size - index * pieceSize);
        received += bytes;
        if (!seen[index]) { seen[index] = 1; distinct += bytes; }
      }
    },
    delivered(originShare) {
      total.delivered++;
      total.objectBytes += size;
      total.originBodyBytes += received;
      total.peerCreditBytes += size - originShare;
      total.overlapBytes += distinct - originShare;
      total.repeatedHttpBytes += received - distinct;
    },
  };
}

// A selected route is a sample at connection establishment. Keep the pair
// label local. It cannot establish a tariff or rule out later ICE changes.
export function routeClass(pair) {
  const types = pair.split("/");
  if (types.includes("relay")) return "relay";
  return types.length === 2 && types.every(type => ["host", "srflx", "prflx"].includes(type)) ? "direct" : "unknown";
}
