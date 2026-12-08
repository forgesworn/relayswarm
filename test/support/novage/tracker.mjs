import { once } from "node:events";
import { WebSocket, WebSocketServer } from "ws";

const identifier = value => typeof value === "string" && value.length === 20;

// Test-only signalling for two local browser seats. Each connection can
// announce several rendition hashes. SDP stays in memory and out of receipts.
export async function startNovageTracker(getOrigin) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/announce", maxPayload: 64 * 1024,
    verifyClient: ({ origin: clientOrigin }) => Boolean(clientOrigin) && clientOrigin === getOrigin() });
  const swarms = new Map();
  const totals = { announces: 0, forwardedOffers: 0, forwardedAnswers: 0 };
  const send = (socket, message) => {
    if (socket?.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify(message));
    return true;
  };
  server.on("connection", socket => {
    socket.on("error", () => socket.terminate());
    socket.on("close", () => {
      for (const [hash, { peers, pending }] of swarms) {
        for (const [id, member] of peers) if (member === socket) peers.delete(id);
        for (const [id, offer] of pending) if (offer.sender === socket || offer.target === socket) pending.delete(id);
        if (!peers.size) swarms.delete(hash);
      }
    });
    socket.on("message", (bytes, binary) => {
      let data;
      try { data = binary ? null : JSON.parse(bytes.toString()); } catch { return; }
      if (data?.action !== "announce" || !identifier(data.info_hash) || !identifier(data.peer_id)) return;
      const { info_hash, peer_id } = data;
      if (!swarms.has(info_hash) && swarms.size < 8) swarms.set(info_hash, { peers: new Map(), pending: new Map() });
      const swarm = swarms.get(info_hash);
      if (!swarm) return;
      const { peers, pending } = swarm;
      if (data.event === "stopped") {
        if (peers.get(peer_id) === socket) {
          peers.delete(peer_id);
          for (const [id, offer] of pending) if (offer.sender === socket || offer.target === socket) pending.delete(id);
          if (!peers.size) swarms.delete(info_hash);
        }
        return;
      }
      const message = { action: "announce", info_hash, peer_id };
      if (data.answer?.type === "answer" && typeof data.answer.sdp === "string" && identifier(data.offer_id)) {
        const request = pending.get(data.to_peer_id);
        if (peers.get(peer_id) === socket && request?.target === socket && request.id === data.offer_id) {
          pending.delete(data.to_peer_id);
          if (request.expiresAt >= performance.now() &&
              send(request.sender, { ...message, offer_id: data.offer_id, answer: data.answer })) totals.forwardedAnswers++;
        }
        return;
      }
      if (peers.has(peer_id) ? peers.get(peer_id) !== socket : peers.size >= 2) return;
      peers.set(peer_id, socket);
      totals.announces++;
      send(socket, { action: "announce", info_hash, interval: 20, complete: 0, incomplete: peers.size });
      const offer = Array.isArray(data.offers) && data.offers.find(value => identifier(value?.offer_id) &&
        value.offer?.type === "offer" && typeof value.offer.sdp === "string");
      const target = [...peers.values()].find(member => member !== socket);
      if (offer && send(target, { ...message, offer_id: offer.offer_id, offer: offer.offer })) {
        pending.set(peer_id, { id: offer.offer_id, sender: socket, target, expiresAt: performance.now() + 50_000 });
        totals.forwardedOffers++;
      }
    });
  });
  await once(server, "listening");
  return {
    url: `ws://127.0.0.1:${server.address().port}/announce`,
    snapshot: () => ({ ...totals }),
    close: () => new Promise((resolve, reject) => {
      for (const socket of server.clients) socket.terminate();
      server.close(error => error ? reject(error) : resolve());
    }),
  };
}
