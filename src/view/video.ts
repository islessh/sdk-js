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

interface Display {
  config: VideoDecoderConfig;
  context: CanvasRenderingContext2D;
  stats: DesktopStats;
  send: Send;
  shown(): void;
  fail(error: unknown): void;
}

export function playback({ config, context, stats, send, shown, fail }: Display) {
  const decoding = new Map<number, number>();
  const canvas = context.canvas;
  let configured = false;
  let needsKey = true;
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
        const submitted = decoding.get(seq);
        if (submitted === undefined || !active) return;
        const decoded = performance.now();
        if (canvas.width !== width || canvas.height !== height) {
          canvas.width = width;
          canvas.height = height;
        }
        context.drawImage(frame, 0, 0, width, height);
        const now = performance.now();
        stats.decodeMs = decoded - submitted;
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

  return {
    configure(bytes: Payload) {
      if (!active) return;
      if (bytes.length !== 4) throw new Error("Invalid display configuration");
      const info = fields(bytes);
      width = info.getUint16(0, true);
      height = info.getUint16(2, true);
      if (!width || !height || width * height > 16_777_216) throw new Error("Invalid desktop size");
      if (configured) {
        restart = true;
        stats.restarts++;
        decoder.reset();
        decoding.clear();
      }
      configured = true;
      needsKey = true;
      stats.decoding = 0;
      decoder.configure({ ...config, codedWidth: width, codedHeight: height });
    },
    accept(data: Payload) {
      if (!active) return;
      if (!configured || data.length <= 13) throw new Error("Invalid AV1 frame");
      const seq = fields(data).getUint32(0, true);
      const key = !!(data[4]! & KEY);
      if (seq !== next || (needsKey && !key)) throw new Error("Invalid desktop frame sequence");
      if (decoding.size >= 10) throw new Error("Desktop frame backlog exceeded");
      needsKey = false;
      next = (seq + 1) >>> 0;
      stats.frames++;
      stats.bytes += data.length - 13;
      if (key) stats.keyFrames++;
      const chunk = new EncodedVideoChunk({
        type: key ? "key" : "delta",
        timestamp: seq,
        data: data.subarray(13),
      });
      decoding.set(seq, performance.now());
      decoder.decode(chunk);
      stats.decoding = decoding.size;
      // Keep the pipeline full, then wait for decoder output before granting more credit.
      if (decoding.size <= 2) acknowledge(seq);
    },
    close() {
      active = false;
      if (decoder.state !== "closed") decoder.close();
      stats.decoding = 0;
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
