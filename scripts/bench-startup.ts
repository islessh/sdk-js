// Set ISLES_API_URL and ISLES_API_KEY for a test account, then run
// node scripts/bench-startup.ts 10 2 for ten fresh size-2 sandboxes, one at a time.
// The first sample includes establishing the API connection.
// Append idle gaps in milliseconds (e.g. 50 250 2000) to time later commands.
import assert from "node:assert/strict";
import { subscribe } from "node:diagnostics_channel";
import type { Socket } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { Isles, type SandboxSize } from "../src/index.ts";

const samples = Number(process.argv[2]);
const size = Number(process.argv[3] ?? 2) as SandboxSize;
const gaps = process.argv.slice(4).map(Number);
if (!Number.isSafeInteger(samples) || samples < 1 || ![1, 2, 4, 8].includes(size) ||
    gaps.some((gap) => !Number.isInteger(gap) || gap < 0 || gap > 2147483647)) {
  throw new Error("Usage: node scripts/bench-startup.ts <samples> [size] [gap_ms ...]");
}
if (!process.env.ISLES_API_URL || !process.env.ISLES_API_KEY) {
  throw new Error("Set ISLES_API_URL and ISLES_API_KEY for a test account");
}

// Only trace the first command. Timings stay blank when Node doesn't emit an
// event or a retry makes the individual connection phases ambiguous.
interface Trace {
  sockets: number;
  dial?: number;
  lookup?: number;
  connected?: number;
  secure?: number;
  open?: number;
}
let active: Trace | undefined;
subscribe("net.client.socket", (event) => {
  const trace = active;
  if (!trace) return;
  trace.sockets++;
  if (trace.sockets !== 1) return;
  trace.dial = performance.now();
  const { socket } = event as { socket: Socket };
  socket.once("lookup", () => (trace.lookup = performance.now()));
  socket.once("connect", () => (trace.connected = performance.now()));
  socket.once("secureConnect", () => (trace.secure = performance.now()));
});
subscribe("undici:websocket:open", () => {
  if (active) active.open = performance.now();
});

function ms(end?: number, start?: number) {
  return end === undefined || start === undefined ? null : Math.round((end - start) * 10) / 10;
}

const client = new Isles();
for (let sample = 1; sample <= samples; sample++) {
  const start = performance.now();
  const box = await client.sandbox({ size });
  try {
    const trace: Trace = { sockets: 0 };
    active = trace;
    const created = performance.now();
    const child = await box.spawn(["true"]);
    const started = performance.now();
    const exit = await child.exited;
    const done = performance.now();
    active = undefined;
    assert.deepEqual(exit, { code: 0, signal: 0 });
    await box.exec(["true"]);
    const second = performance.now();
    const paused = [];
    let last = second;
    for (const gap of gaps) {
      await wait(gap);
      const before = performance.now();
      await box.exec(["true"]);
      const after = performance.now();
      paused.push({ gap_ms: gap, idle_ms: ms(before, last), exec_ms: ms(after, before) });
      last = after;
    }
    const { dial, lookup, connected, secure } = trace.sockets === 1 ? trace : {};
    console.log(JSON.stringify({
      sample,
      size,
      create_ms: ms(created, start),
      sockets: trace.sockets,
      lookup_ms: ms(lookup, dial),
      tcp_ms: ms(connected, lookup ?? dial),
      tls_ms: ms(secure, connected),
      upgrade_ms: ms(trace.open, secure ?? connected),
      connection_ms: ms(trace.open, created),
      first_exec_ms: ms(done, created),
      create_to_started_ms: ms(started, start),
      create_to_exit_ms: ms(done, start),
      second_exec_ms: ms(second, done),
      ...(paused.length ? { paused } : {}),
    }));
  } finally {
    active = undefined;
    await box.rm();
  }
}
