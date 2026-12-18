import assert from "node:assert/strict";
import { test } from "node:test";
import { Connection } from "../src/exec.ts";

class Socket {
  static OPEN = 1;
  static all: Socket[] = [];
  readyState = 1;
  sent: any[] = [];
  onopen?: () => void;
  onmessage?: (e: { data: unknown }) => void;
  onclose?: () => void;
  constructor() {
    Socket.all.push(this);
    queueMicrotask(() => this.onopen?.());
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
  event(data: object) {
    this.onmessage?.({ data: JSON.stringify({ id: 1, ...data }) });
  }
  frame(seq: number, value: number) {
    const data = new ArrayBuffer(14);
    const view = new DataView(data);
    view.setUint32(0, 1);
    view.setUint8(4, 1);
    view.setBigUint64(5, BigInt(seq));
    view.setUint8(13, value);
    this.onmessage?.({ data });
  }
}

async function socket(n: number) {
  for (let i = 0; i < 300; i++) {
    const active = Socket.all[n];
    if (active?.sent.length) return active;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("socket never opened");
}

function setup(t: import("node:test").TestContext) {
  const saved = globalThis.WebSocket;
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  Socket.all = [];
  const connection = new Connection(async () => ({ url: "https://ctl.test", token: "test" }));
  t.after(() => {
    connection.close();
    globalThis.WebSocket = saved;
  });
  return connection;
}

test("confirm exactly once and resume output from sequence zero", async (t) => {
  const channel = setup(t);
  const bytes: number[] = [];
  const wait = channel.spawn(["echo"], { onStdout: (b) => bytes.push(...b) });
  const first = await socket(0);
  first.event({ ev: "started", process: 44 });
  const process = await wait;
  first.close();
  const second = await socket(1);
  assert.deepEqual(second.sent, [{ op: "attach", id: 1, process: 44, from_seq: 0 }]);
  second.event({ ev: "started", process: 44 });
  second.frame(0, 97);
  second.close();
  const third = await socket(2);
  assert.equal(third.sent[0].from_seq, 1);
  third.event({ ev: "started", process: 44 });
  third.frame(0, 97);
  third.frame(1, 98);
  third.event({ ev: "exit", code: 0, signal: 0 });
  assert.deepEqual(await process.exited, { code: 0, signal: 0 });
  assert.deepEqual(bytes, [97, 98]);
});

test("never replay an unacknowledged spawn", async (t) => {
  const channel = setup(t);
  const wait = channel.spawn(["echo"]);
  (await socket(0)).close();
  await assert.rejects(wait, { code: "unreachable" });
  assert.equal(Socket.all.length, 1);
});

test("an invalid frame terminates streams and reports a protocol error", async (t) => {
  const channel = setup(t);
  const wait = channel.spawn(["echo"]);
  const transport = await socket(0);
  transport.onmessage?.({ data: new ArrayBuffer(12) });
  await assert.rejects(wait, { code: "invalid_response" });
});
