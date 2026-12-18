import { Op, fields, type Payload, type Send } from "./protocol.ts";
import type { DesktopStats } from "./types.ts";

export const codec = "av01.0.08M.08";

export async function decoderConfig(agent: string): Promise<VideoDecoderConfig | undefined> {
  const config = { codec, optimizeForLatency: true };
  // Firefox's hardware path can hold the last AV1 frame until the next update arrives.
  if (/Windows NT|Macintosh/.test(agent) && /Firefox\//.test(agent)) {
    const software = { ...config, hardwareAcceleration: "prefer-software" as const };
    if ((await VideoDecoder.isConfigSupported(software)).supported) return software;
  }
  return (await VideoDecoder.isConfigSupported(config)).supported ? config : undefined;
}

const KEY = 1;
const START = 2;

interface Frame {
  data: Payload;
  received: number;
}
interface Display {
  config: VideoDecoderConfig;
  context: CanvasRenderingContext2D;
  stats: DesktopStats;
  send: Send;
  shown(): void;
  fail(error: unknown): void;
}

export function playback({ config, context, stats, send, shown, fail }: Display) {
  const queue = new Map<number, Frame>();
  const decoding = new Map<number, { received: number; submitted: number }>();
  const canvas = context.canvas;
  let first: number | undefined;
  let next = 1;
  let lastDraw = 0;
  let restart = false;
  let width = 0;
  let height = 0;
  let active = true;
  let acknowledged = 0;

  function acknowledge(seq: number) {
    if (((seq - acknowledged) | 0) <= 0) return;
    acknowledged = seq;
    send(Op.ack, Uint8Array.of(seq, seq >> 8, seq >> 16, seq >> 24));
  }

  const decoder = new VideoDecoder({
    error: fail,
    output(frame) {
      try {
        const seq = frame.timestamp;
        const timing = decoding.get(seq);
        if (!timing || !active) return;
        const decoded = performance.now();
        if (canvas.width !== width || canvas.height !== height) {
          canvas.width = width;
          canvas.height = height;
        }
        context.drawImage(frame, 0, 0, width, height);
        const now = performance.now();
        stats.decodeMs = decoded - timing.submitted;
        stats.totalWaitMs += timing.submitted - timing.received;
        stats.totalDecodeMs += stats.decodeMs;
        stats.totalDrawMs += now - decoded;
        stats.shown++;
        if (restart && lastDraw) stats.restartMs = now - lastDraw;
        lastDraw = now;
        restart = false;
        decoding.delete(seq);
        stats.decoding = decoding.size;
        acknowledge(seq);
        shown();
      } catch (error) {
        fail(error);
      } finally {
        frame.close();
      }
    },
  });

  function drain() {
    if (first === undefined) return;
    for (;;) {
      const item = queue.get(next);
      if (!item) break;
      const flags = item.data[4]!;
      if (flags & START && next !== first) break;
      const key = !!(flags & KEY);
      if (next === first && (!key || !(flags & START))) throw new Error("Missing stream start");
      const chunk = new EncodedVideoChunk({
        type: key ? "key" : "delta",
        timestamp: next,
        data: item.data.subarray(13),
      });
      decoding.set(next, { received: item.received, submitted: performance.now() });
      decoder.decode(chunk);
      if (decoding.size <= 2) acknowledge(next);
      queue.delete(next);
      next = (next + 1) >>> 0;
    }
    stats.decoding = decoding.size;
    stats.outOfOrder = queue.size;
  }

  return {
    configure(bytes: Payload) {
      if (!active) return;
      if (bytes.length !== 8) throw new Error("Invalid display configuration");
      const info = fields(bytes);
      width = info.getUint16(0, true);
      height = info.getUint16(2, true);
      if (!width || !height || width * height > 16_777_216) throw new Error("Invalid desktop size");
      if (first !== undefined) {
        restart = true;
        stats.restarts++;
        decoder.reset();
        decoding.clear();
      }
      first = next = info.getUint32(4, true);
      for (const seq of queue.keys()) {
        if (((seq - next) | 0) < 0) queue.delete(seq);
      }
      decoder.configure({ ...config, codedWidth: width, codedHeight: height });
      drain();
    },
    accept(data: Payload) {
      if (!active) return;
      if (data.length <= 13) throw new Error("Empty AV1 frame");
      const seq = fields(data).getUint32(0, true);
      if (((seq - next) | 0) < 0 || queue.has(seq)) return;
      if (queue.size + decoding.size >= 10) throw new Error("Desktop frame backlog exceeded");
      stats.frames++;
      stats.bytes += data.length - 13;
      stats.keyFrames += data[4]! & KEY;
      queue.set(seq, { received: performance.now(), data });
      drain();
    },
    close() {
      active = false;
      if (decoder.state !== "closed") decoder.close();
      stats.outOfOrder = stats.decoding = 0;
      queue.clear();
      decoding.clear();
    },
  };
}

export function cursor(canvas: HTMLCanvasElement, bytes: Payload) {
  const info = fields(bytes);
  const w = info.getUint16(0, true),
    h = info.getUint16(2, true);
  const x = info.getUint16(4, true),
    y = info.getUint16(6, true);
  if (!w || !h || w > 128 || h > 128 || bytes.length !== 8 + 4 * w * h) return;
  const icon = document.createElement("canvas");
  icon.width = w;
  icon.height = h;
  const rgba = new Uint8ClampedArray(bytes.buffer, bytes.byteOffset + 8, w * h * 4);
  icon.getContext("2d")?.putImageData(new ImageData(rgba, w, h), 0, 0);
  canvas.style.cursor = "url(" + icon.toDataURL() + ") " + x + " " + y + ", default";
}
