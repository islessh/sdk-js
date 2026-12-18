import { decode, encode, fields, Op, packet, receive, type Payload, type Send } from "./protocol.ts";
import { cursor, playback } from "./video.ts";
import type { DesktopStats, NodeAccess, ViewEnd, ViewState } from "./types.ts";

interface Session {
  config: VideoDecoderConfig;
  node: NodeAccess;
  context: CanvasRenderingContext2D;
  stats: DesktopStats;
  signal: AbortSignal;
  attach(send: Send): void;
  change(state: ViewState): void;
  copy(text: string): void;
}

async function frame(stream: ReadableStream<Uint8Array>, accept: (data: Payload) => void) {
  let found = false;
  for await (const { kind, data } of receive(stream, 4 << 20)) {
    if (found || kind !== Op.frame) throw new Error("Unexpected video stream");
    found = true;
    accept(data);
  }
  if (!found) throw new Error("Video stream ended early");
}

async function frames(transport: WebTransport, accept: (data: Payload) => void, fail: (e: unknown) => void) {
  const reader = transport.incomingUnidirectionalStreams.getReader();
  let count = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      if (++count > 8) throw new Error("Too many video streams");
      void frame(value, accept)
        .catch(fail)
        .finally(() => count--);
    }
  } finally {
    reader.releaseLock();
  }
}

export async function session(s: Session): Promise<ViewEnd> {
  const { context, stats, signal } = s;
  const transport = new WebTransport(new URL("/v1/desktop", s.node.url).href);
  let finish!: (end: ViewEnd) => void;
  const closed = new Promise<ViewEnd>((resolve) => {
    finish = resolve;
  });
  const fail = () => finish({ code: 0, reason: "Desktop connection interrupted" });
  const stopped = () => finish({ code: 0, reason: "Closed" });
  signal.addEventListener("abort", stopped, { once: true });
  void transport.closed.then(
    ({ closeCode, reason }) =>
      finish({
        code: closeCode ?? 0,
        reason: reason || "Connection closed",
      }),
    fail,
  );

  let ended = false;
  let player: ReturnType<typeof playback> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const timeout = setTimeout(fail, 30_000);
  async function run() {
    await transport.ready;
    if (ended) return;
    const control = await transport.createBidirectionalStream();
    if (ended) return;
    const writer = control.writable.getWriter();
    const moves = transport.datagrams.writable.getWriter();
    let pending = 0;
    let moving = false;
    const send: Send = (kind, body, lossy) => {
      if (ended) return;
      if (lossy && moving) return;
      if (pending >= 1024) return fail();
      if (lossy) moving = true;
      pending++;
      const channel = lossy ? moves : writer;
      void channel
        .write(packet(kind, body))
        .catch(fail)
        .finally(() => {
          if (lossy) moving = false;
          pending--;
        });
    };
    send(Op.auth, encode(s.node.token));
    let ping = 0;
    const video = (player = playback({
      config: s.config,
      context,
      stats,
      send,
      fail,
      shown: () => {
        s.attach(send);
        s.change("streaming");
      },
    }));
    void frames(transport, video.accept, fail).catch(fail);

    for await (const { kind, data } of receive(control.readable, 1 << 20)) {
      if (ended) return;
      switch (kind) {
        case Op.waking:
          s.change("waking");
          break;
        case Op.config:
          clearTimeout(timeout);
          ping = 0;
          video.configure(data);
          heartbeat ??= setInterval(() => {
            if (ping) {
              if (performance.now() - ping > 6000) fail();
            } else {
              ping = performance.now();
              send(Op.sync);
            }
          }, 2000);
          break;
        case Op.done:
          if (ping) stats.roundTripMs = performance.now() - ping;
          ping = 0;
          break;
        case Op.copied:
          stats.copies++;
          s.copy(decode(data));
          break;
        case Op.cursor:
          cursor(context.canvas, data);
          break;
        case Op.end:
          finish({ code: fields(data).getUint16(0, true), reason: decode(data.subarray(2)) });
          return;
        default:
          throw new Error("Unexpected desktop command");
      }
    }
    fail();
  }

  void run().catch(fail);
  try {
    return await closed;
  } finally {
    ended = true;
    signal.removeEventListener("abort", stopped);
    player?.close();
    clearTimeout(timeout);
    clearInterval(heartbeat);
    transport.close();
  }
}
