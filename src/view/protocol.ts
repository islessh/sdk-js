export const Op = {
  config: 1,
  frame: 2,
  cursor: 3,
  done: 5,
  copied: 6,
  waking: 7,
  ack: 16,
  pointer: 17,
  button: 18,
  wheel: 19,
  key: 20,
  text: 21,
  clipboard: 22,
  sync: 34,
} as const;

export type Send = (kind: number, data?: Uint8Array, move?: boolean) => void;
export type Payload = Uint8Array<ArrayBuffer>;
export const encode = (value: string) => new TextEncoder().encode(value);
export const decode = (value: Uint8Array) => new TextDecoder().decode(value);
export const fields = (data: Uint8Array) => new DataView(data.buffer, data.byteOffset, data.length);

// A binary WebSocket message carries exactly one command, including its opcode.
export function packet(kind: number, data?: Uint8Array): Payload {
  const bytes = new Uint8Array(1 + (data?.length ?? 0));
  bytes[0] = kind;
  if (data) bytes.set(data, 1);
  return bytes;
}

export function coords(x: number, y: number) {
  return Uint8Array.of(x, x >> 8, y, y >> 8);
}
