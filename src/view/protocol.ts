export const Op = {
  config: 1,
  frame: 2,
  cursor: 3,
  done: 5,
  copied: 6,
  waking: 7,
  end: 8,
  ack: 16,
  pointer: 17,
  button: 18,
  wheel: 19,
  key: 20,
  text: 21,
  clipboard: 22,
  sync: 34,
  auth: 48,
} as const;

export type Send = (kind: number, data?: Uint8Array, lossy?: boolean) => void;
export type Payload = Uint8Array<ArrayBuffer>;
export const encode = (value: string) => new TextEncoder().encode(value);
export const decode = (value: Uint8Array) => new TextDecoder().decode(value);
export const fields = (data: Uint8Array) => new DataView(data.buffer, data.byteOffset, data.length);

const HEADER = 5;

export function packet(kind: number, data?: Uint8Array): Payload {
  const size = data?.length ?? 0;
  const bytes = new Uint8Array(HEADER + size);
  bytes[0] = kind;
  fields(bytes).setUint32(1, size, true);
  if (data) bytes.set(data, HEADER);
  return bytes;
}

export function coords(x: number, y: number) {
  return Uint8Array.of(x, x >> 8, y, y >> 8);
}

export async function* receive(source: ReadableStream<Uint8Array>, limit: number) {
  const reader = source.getReader();
  const header = new Uint8Array(HEADER);
  let block = header;
  let used = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        if (used || block !== header) throw new Error("Truncated desktop message");
        return;
      }
      for (let at = 0; at < value.length;) {
        const n = Math.min(value.length - at, block.length - used);
        block.set(value.subarray(at, at + n), used);
        used += n;
        at += n;
        if (used !== block.length) continue;
        used = 0;
        if (block === header) {
          const count = fields(header).getUint32(1, true);
          if (count > limit) throw new Error("Desktop message exceeds limit");
          block = new Uint8Array(count);
          if (count) continue;
        }
        yield { kind: header[0]!, data: block };
        block = header;
      }
    }
  } finally {
    reader.releaseLock();
  }
}
