import { once } from "node:events";
import { createConnection, createServer } from "node:net";
import { setTimeout as pause } from "node:timers/promises";

const host = "127.0.0.1";
const connectTimeoutMs = 2000;
const retryIntervalMs = 25;
const now = () => performance.timeOrigin + performance.now();

/** Relay one owned TCP session and suspend only sender-to-receiver bytes. */
export async function startBroadcastRtmpSuspension({ receiverPort }) {
  if (!Number.isInteger(receiverPort) || receiverPort < 1 || receiverPort > 65535) {
    throw new TypeError("Invalid RTMP suspension receiver port.");
  }

  const connected = Promise.withResolvers();
  void connected.promise.catch(() => {});
  const cancel = new AbortController();
  let sender, receiver, pending, connecting, closing, failure;
  let state = "listening", attempts = 0, heldAtEpochMs = null, resumedAtEpochMs = null;

  function stop(next, error) {
    if (["ended", "failed", "closed"].includes(state)) return;
    state = next;
    failure = error?.message ?? null;
    connected.reject(error ?? new Error("RTMP suspension relay ended before readiness."));
    cancel.abort();
    sender?.destroy();
    receiver?.destroy();
    pending?.destroy();
  }

  function watch(socket) {
    socket.on("error", error => stop("failed", error));
    socket.once("close", () => {
      if (state === "connecting" || state === "holding") {
        stop("failed", new Error("RTMP suspension connection closed prematurely."));
      } else stop("ended");
    });
  }

  async function connectReceiver() {
    const timeout = AbortSignal.timeout(connectTimeoutMs);
    const signal = AbortSignal.any([cancel.signal, timeout]);
    try {
      while (true) {
        signal.throwIfAborted();
        attempts++;
        const socket = pending = createConnection({ host, port: receiverPort, allowHalfOpen: true });
        try {
          await once(socket, "connect", { signal });
          signal.throwIfAborted();
        } catch (error) {
          socket.destroy();
          if (error.code !== "ECONNREFUSED") throw error;
          await pause(retryIntervalMs, undefined, { signal });
          continue;
        }
        receiver = socket;
        pending = undefined;
        receiver.setNoDelay(true);
        watch(receiver);
        receiver.pipe(sender);
        sender.pipe(receiver);
        state = "forwarding";
        connected.resolve();
        return;
      }
    } catch (error) {
      if (timeout.aborted && !cancel.signal.aborted) {
        stop("failed", new Error(`RTMP suspension receiver did not connect within ${connectTimeoutMs} ms.`));
      } else if (!cancel.signal.aborted) stop("failed", error);
    }
  }

  const server = createServer({ allowHalfOpen: true, pauseOnConnect: true }, socket => {
    if (sender || state !== "listening") { socket.destroy(); return; }
    sender = socket;
    sender.setNoDelay(true);
    watch(sender);
    state = "connecting";
    connecting = connectReceiver();
  });
  await once(server.listen(0, host), "listening");
  server.on("error", error => stop("failed", error));

  function snapshot() {
    return { state, held: state === "holding", senderConnected: sender !== undefined && !sender.destroyed,
      receiverConnected: receiver !== undefined && !receiver.destroyed, attempts,
      // Counts bytes submitted to the outbound socket, including any queued writes.
      forwardedUpstreamBytes: receiver?.bytesWritten ?? 0, queuedUpstreamBytes: receiver?.writableLength ?? 0,
      heldAtEpochMs, resumedAtEpochMs, failure: failure ?? null };
  }

  function hold() {
    if (state !== "forwarding") throw new Error("RTMP suspension relay is not forwarding.");
    sender.pause();
    sender.unpipe(receiver);
    state = "holding";
    heldAtEpochMs = now();
    resumedAtEpochMs = null;
    return snapshot();
  }

  function resume() {
    if (state !== "holding") throw new Error("RTMP suspension relay is not holding.");
    resumedAtEpochMs = now();
    state = "forwarding";
    sender.pipe(receiver);
    return snapshot();
  }

  function close() {
    if (closing) return closing;
    const socketsClosed = [sender, receiver, pending].filter(socket => socket && !socket.closed)
      .map(socket => new Promise(resolve => socket.once("close", resolve)));
    const serverClosed = new Promise(resolve => server.close(resolve));
    stop("closed");
    state = "closed";
    closing = Promise.all([serverClosed, connecting, ...socketsClosed]).then(snapshot);
    return closing;
  }

  return { port: server.address().port, ready: () => connected.promise, hold, resume, snapshot, close };
}
