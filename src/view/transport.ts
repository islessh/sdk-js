import { decode, Op, packet, type Send } from "./protocol.ts";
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

export async function session(s: Session): Promise<ViewEnd> {
  const { context, stats, signal } = s;
  const url = new URL("/v1/desktop", s.node.url);
  url.protocol = "wss:";
  const socket = new WebSocket(url);
  socket.binaryType = "arraybuffer";
  let finish!: (end: ViewEnd) => void;
  const closed = new Promise<ViewEnd>((resolve) => {
    finish = resolve;
  });
  const fail = () => finish({ code: 0, reason: "Desktop connection interrupted" });
  const stopped = () => finish({ code: 0, reason: "Closed" });
  const timeout = setTimeout(fail, 30_000);
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let ping = 0;
  let moveTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingMove: Uint8Array | undefined;

  function flushMove() {
    moveTimer = undefined;
    if (pendingMove) send(Op.pointer, pendingMove, true);
  }

  const send: Send = (kind, data, move) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    // Coalesce motion under pressure. A click supplies its own exact position.
    if (kind === Op.pointer) {
      if (move && socket.bufferedAmount > 16_384) {
        pendingMove = data;
        moveTimer ??= setTimeout(flushMove, 16);
        return;
      }
      pendingMove = undefined;
    }
    if (socket.bufferedAmount > 2 << 20) return fail();
    socket.send(packet(kind, data));
  };

  function sync() {
    if (!ping) {
      ping = performance.now();
      send(Op.sync);
    } else if (performance.now() - ping > 6000) fail();
  }

  let closePlayer: (() => void) | undefined;
  try {
    signal.addEventListener("abort", stopped, { once: true });
    socket.onclose = ({ code, reason }) => {
      // The node uses private WebSocket codes for errors after the upgrade.
      finish({
        code: code >= 4400 && code < 4600 ? code - 4000 : 0,
        reason: reason || "Connection closed",
      });
    };
    socket.onopen = () => socket.send(s.node.token);
    const player = playback({
      config: s.config,
      context,
      stats,
      send,
      fail,
      shown() {
        s.attach(send);
        s.change("streaming");
      },
    });
    closePlayer = player.close;
    socket.onmessage = (event) => {
      try {
        if (!(event.data instanceof ArrayBuffer) || event.data.byteLength > (4 << 20) + 1)
          return fail();
        const bytes = new Uint8Array(event.data);
        const data = bytes.subarray(1);
        switch (bytes[0]) {
          case Op.waking:
            s.change("waking");
            break;
          case Op.config:
            player.configure(data);
            clearTimeout(timeout);
            ping = 0;
            heartbeat ??= setInterval(sync, 2000);
            break;
          case Op.frame:
            player.accept(data);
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
          default:
            fail();
        }
      } catch {
        fail();
      }
    };
    return await closed;
  } finally {
    signal.removeEventListener("abort", stopped);
    clearTimeout(timeout);
    clearTimeout(moveTimer);
    clearInterval(heartbeat);
    socket.onopen = socket.onmessage = socket.onclose = null;
    socket.close();
    closePlayer?.();
  }
}
