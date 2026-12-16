// This file imports nothing, so a node serves it unchanged as the viewer at `/desktop`; scripts/build-viewer.sh builds it.

export interface NodeAccess {
  url: string;
  token: string;
}

// Each message is a kind byte, a four-byte little-endian body length, then the body.
const CONFIG = 1;
const FRAME = 2;
const CURSOR = 3;
const WAKING = 7;
const END = 8;
const ACK = 16;
/** Frames the decoder may queue before acknowledgements wait for display. */
const DECODER_BACKLOG = 2;
const POINTER = 17;
const BUTTON = 18;
const WHEEL = 19;
const KEY = 20;
const TEXT = 21;
const CLIPBOARD = 22;
const COPIED = 6;
const SYNC = 34;
const DONE = 5;
const AUTH = 48;
const HEADER = 5;
/** AV1 main profile, level 4.0, 8-bit, as the streamer sends. */
const CODEC = "av01.0.08M.08";

function message(kind: number, body: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(HEADER + body.length);
  out[0] = kind;
  new DataView(out.buffer).setUint32(1, body.length, true);
  out.set(body, HEADER);
  return out;
}

function numbers(...values: number[]): Uint8Array {
  const out = new Uint8Array(values.length * 2);
  const view = new DataView(out.buffer);
  values.forEach((value, index) => view.setUint16(index * 2, value & 0xffff, true));
  return out;
}

async function messages(stream: ReadableStream<Uint8Array>, each: (kind: number, body: Uint8Array) => void): Promise<void> {
  const reader = stream.getReader();
  let held = new Uint8Array(0);
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    const joined = new Uint8Array(held.length + value.length);
    joined.set(held);
    joined.set(value, held.length);
    held = joined;
    for (;;) {
      if (held.length < HEADER) break;
      const length = new DataView(held.buffer, held.byteOffset).getUint32(1, true);
      if (held.length < HEADER + length) break;
      each(held[0]!, held.subarray(HEADER, HEADER + length));
      held = held.slice(HEADER + length);
    }
  }
}

// KeyboardEvent.code to the Linux key code of the same physical key.
const KEYS: Record<string, number> = (() => {
  const keys: Record<string, number> = {
    Escape: 1, Minus: 12, Equal: 13, Backspace: 14, Tab: 15, BracketLeft: 26, BracketRight: 27, Enter: 28,
    ControlLeft: 29, Semicolon: 39, Quote: 40, Backquote: 41, ShiftLeft: 42, Backslash: 43, Comma: 51, Period: 52,
    Slash: 53, ShiftRight: 54, NumpadMultiply: 55, AltLeft: 56, Space: 57, CapsLock: 58, NumLock: 69, ScrollLock: 70,
    Numpad7: 71, Numpad8: 72, Numpad9: 73, NumpadSubtract: 74, Numpad4: 75, Numpad5: 76, Numpad6: 77, NumpadAdd: 78,
    Numpad1: 79, Numpad2: 80, Numpad3: 81, Numpad0: 82, NumpadDecimal: 83, IntlBackslash: 86, F11: 87, F12: 88,
    NumpadEnter: 96, ControlRight: 97, NumpadDivide: 98, PrintScreen: 99, AltRight: 100, Home: 102, ArrowUp: 103,
    PageUp: 104, ArrowLeft: 105, ArrowRight: 106, End: 107, ArrowDown: 108, PageDown: 109, Insert: 110, Delete: 111,
    Pause: 119, MetaLeft: 125, MetaRight: 126, ContextMenu: 127,
  };
  "1234567890".split("").forEach((digit, index) => (keys[`Digit${digit}`] = 2 + index));
  "QWERTYUIOP".split("").forEach((letter, index) => (keys[`Key${letter}`] = 16 + index));
  "ASDFGHJKL".split("").forEach((letter, index) => (keys[`Key${letter}`] = 30 + index));
  "ZXCVBNM".split("").forEach((letter, index) => (keys[`Key${letter}`] = 44 + index));
  for (let f = 1; f <= 10; f++) keys[`F${f}`] = 58 + f;
  return keys;
})();

/** The desktop cannot be shown. `code` is `unsupported` when the browser lacks a required feature. */
export class ViewError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ViewError";
    this.code = code;
  }
}

/** Running totals for a view's stream. */
export interface DesktopStats {
  /** Video frames received, the key frames among them, and their total bytes. */
  frames: number;
  keyFrames: number;
  bytes: number;
  /** Frames decoded and drawn. */
  shown: number;
  /** The time from arrival to display for the last frame, in milliseconds. */
  decodeMs: number;
  /** Frames queued in the decoder, and frames held for an earlier frame that has not arrived. */
  decoding: number;
  outOfOrder: number;
  /** The last measured round trip to the sandbox's display, in milliseconds. 0 until measured. */
  roundTripMs: number;
  /** Copies received from the sandbox, and pastes sent to it. */
  copies: number;
  pastes: number;
  /** Reconnections after a lost connection. */
  reconnects: number;
  /**
   * Stream restarts on the same connection, as happens when a snapshot is
   * taken, and the gap in milliseconds between the last picture before the
   * latest restart and the first picture after it.
   */
  restarts: number;
  restartMs: number;
}

/**
 * A view's state: `connecting` for the first time, `waking` a sleeping
 * sandbox, `streaming`, or `reconnecting` after a lost connection.
 */
export type ViewState = "connecting" | "waking" | "streaming" | "reconnecting";

/**
 * Why a view ended permanently. `code` follows HTTP: 401 and 403 for a
 * rejected token, 404 for a deleted sandbox, 409 for a stopped sandbox. 0
 * means the connection was lost and the view is not reconnecting.
 */
export interface ViewEnd {
  code: number;
  reason: string;
}

export interface DesktopView {
  /** The desktop's size in pixels, once known. */
  readonly width: number;
  readonly height: number;
  readonly state: ViewState;
  /** Resolves when the view ends permanently: with a `ViewEnd`, or with `undefined` after `close()`. */
  readonly closed: Promise<ViewEnd | undefined>;
  /** Return the stream's running totals. */
  stats(): DesktopStats;
  /** Type text into the desktop, key by key. */
  type(text: string): void;
  /** Put text on the sandbox's clipboard, for the next paste there. */
  setClipboard(text: string): void;
  /** Put text on the sandbox's clipboard and paste it at the keyboard focus. */
  paste(text: string): void;
  close(): void;
}

export interface ViewOptions {
  /** Watch only: send no pointer or keyboard input. */
  readOnly?: boolean;
  /**
   * Called with the text whenever something is copied in the sandbox.
   * Without it, the text goes to the local clipboard, which the browser
   * allows while the page has focus.
   */
  onCopy?: (text: string) => void;
  /** Called whenever the view's state changes. */
  onState?: (state: ViewState) => void;
  /** Reconnect after a lost connection, with no limit on attempts. Defaults to true. `false` ends the view instead. */
  reconnect?: boolean;
}

const AGAIN = [250, 500, 1000, 2000, 4000];
const PING_EVERY = 2000;
const PING_LOST = 5000;

interface Link {
  send(kind: number, body: Uint8Array): void;
  sendLossy(kind: number, body: Uint8Array): void;
  drop(): void;
  decoding(): number;
  outOfOrder(): number;
}

/**
 * Show a sandbox's desktop in `canvas` and forward the canvas's pointer and
 * keyboard input to it. Browsers only: it requires WebTransport and an AV1
 * decoder (`VideoDecoder`), which current Chrome, Edge and Firefox have.
 *
 * The view reconnects after a lost connection and keeps the last picture on
 * screen meanwhile. It stops at `close()` or when the node ends the view
 * permanently.
 */
export async function viewDesktop(canvas: HTMLCanvasElement, access: NodeAccess, options: ViewOptions = {}): Promise<DesktopView> {
  if (typeof WebTransport === "undefined" || typeof VideoDecoder === "undefined") {
    throw new ViewError("unsupported", "this browser lacks WebTransport or video decoding: use a current Chrome, Edge or Firefox");
  }
  const support = await VideoDecoder.isConfigSupported({ codec: CODEC });
  if (!support.supported) throw new ViewError("unsupported", "this browser cannot decode AV1 video: use a current Chrome, Edge or Firefox");

  const context = canvas.getContext("2d")!;
  let [width, height] = [0, 0];
  let state: ViewState = "connecting";
  let ended = false;
  let link: Link | undefined;
  let finish: (why: ViewEnd | undefined) => void = () => {};
  const closed = new Promise<ViewEnd | undefined>((resolve) => (finish = resolve));
  const totals = { frames: 0, keyFrames: 0, bytes: 0, shown: 0, decodeMs: 0, roundTripMs: 0, copies: 0, pastes: 0, reconnects: 0, restarts: 0, restartMs: 0 };
  const now = () => performance.now();
  const is = (next: ViewState) => {
    if (ended || state === next) return;
    state = next;
    options.onState?.(next);
  };
  const send = (kind: number, body: Uint8Array) => link?.send(kind, body);

  async function connect(): Promise<ViewEnd | undefined> {
    const transport = new WebTransport(`${access.url}/v1/desktop`);
    let final: ViewEnd | undefined;
    let over = false;
    let control: WebTransportBidirectionalStream;
    try {
      await transport.ready;
      if (ended) throw new Error("closed");
      control = await transport.createBidirectionalStream();
    } catch {
      try {
        transport.close();
      } catch {}
      return undefined;
    }
    const up = control.writable.getWriter();
    const datagrams = transport.datagrams.writable.getWriter();
    const write = (kind: number, body: Uint8Array) => void up.write(message(kind, body)).catch(() => {});
    write(AUTH, new TextEncoder().encode(access.token));

    // Frames arrive on separate streams and can overtake each other, but the decoder needs them in order.
    const waiting = new Map<number, { key: boolean; data: Uint8Array }>();
    const arrived = new Map<number, number>();
    const unacknowledged = new Set<number>();
    let next = 1;
    let configure = false;
    let configs = 0;
    let lastShown = 0;
    let restarting = false;
    let pinged = 0;
    const drop = () => {
      if (over) return;
      over = true;
      try {
        transport.close();
      } catch {}
    };
    const decoder = new VideoDecoder({
      output(frame) {
        const sequence = frame.timestamp;
        if (over) return frame.close();
        context.drawImage(frame, 0, 0);
        frame.close();
        totals.shown++;
        const shown = now();
        if (restarting && lastShown) totals.restartMs = shown - lastShown;
        [restarting, lastShown] = [false, shown];
        const since = arrived.get(sequence);
        arrived.delete(sequence);
        if (since !== undefined) totals.decodeMs = shown - since;
        if (unacknowledged.delete(sequence)) acknowledge(sequence);
        is("streaming");
      },
      // A new connection starts with a key frame, so a decoder error reconnects.
      error: drop,
    });
    const acknowledge = (sequence: number) => {
      const body = new Uint8Array(4);
      new DataView(body.buffer).setUint32(0, sequence, true);
      write(ACK, body);
    };
    // Acknowledge a frame when it is handed to the decoder. Some browsers show a frame only after later frames arrive,
    // so acknowledging on display would cap the stream's rate. If the decoder has a backlog, acknowledge on display instead,
    // which slows the streamer to what this browser can decode.
    const decode = () => {
      if (over) return;
      for (let frame = waiting.get(next); frame; frame = waiting.get(next)) {
        waiting.delete(next);
        if (frame.key && configure) {
          configure = false;
          if (decoder.state === "configured") decoder.reset();
          decoder.configure({ codec: CODEC, codedWidth: width, codedHeight: height, optimizeForLatency: true });
          arrived.clear();
          unacknowledged.clear();
        }
        if (decoder.state !== "configured") return drop();
        arrived.set(next, now());
        decoder.decode(new EncodedVideoChunk({ type: frame.key ? "key" : "delta", timestamp: next, data: frame.data }));
        if (decoder.decodeQueueSize > DECODER_BACKLOG) unacknowledged.add(next);
        else acknowledge(next);
        next++;
      }
    };

    void messages(control.readable, (kind, body) => {
      const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
      if (kind === CONFIG) {
        const [w, h] = [view.getUint16(0, true), view.getUint16(2, true)];
        // Resizing a canvas clears it, so resize only when the size changes.
        if (w !== canvas.width || h !== canvas.height) [canvas.width, canvas.height] = [w, h];
        [width, height] = [w, h];
        configure = true;
        if (configs++) {
          // A snapshot pauses the sandbox and restarts the streamer, which never answers a pending ping.
          totals.restarts++;
          [restarting, pinged] = [true, 0];
        }
        decode();
      } else if (kind === WAKING) {
        is("waking");
      } else if (kind === END) {
        final = { code: view.getUint16(0, true), reason: new TextDecoder().decode(body.subarray(2)) };
        drop();
      } else if (kind === DONE) {
        if (pinged) totals.roundTripMs = now() - pinged;
        pinged = 0;
      } else if (kind === COPIED) {
        totals.copies++;
        const text = new TextDecoder().decode(body);
        if (options.onCopy) options.onCopy(text);
        else void navigator.clipboard?.writeText(text).catch(() => {});
      } else if (kind === CURSOR) {
        // The browser draws the pointer so it moves without delay.
        const [w, h, hotX, hotY] = [0, 2, 4, 6].map((at) => view.getUint16(at, true)) as [number, number, number, number];
        if (w === 0 || h === 0) return;
        const picture = document.createElement("canvas");
        [picture.width, picture.height] = [w, h];
        picture.getContext("2d")!.putImageData(new ImageData(new Uint8ClampedArray(body.slice(8)), w, h), 0, 0);
        canvas.style.cursor = `url(${picture.toDataURL()}) ${hotX} ${hotY}, default`;
      }
    }).catch(() => {});

    void (async () => {
      const streams = transport.incomingUnidirectionalStreams.getReader();
      for (;;) {
        const { value: stream, done } = await streams.read();
        if (done) return;
        void messages(stream as ReadableStream<Uint8Array>, (kind, body) => {
          if (kind !== FRAME || body.length < 13) return;
          const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
          totals.frames++;
          totals.bytes += body.length;
          if (body[4]! & 1) totals.keyFrames++;
          waiting.set(view.getUint32(0, true), { key: (body[4]! & 1) !== 0, data: body.slice(13) });
          if (width) decode();
        }).catch(() => {});
      }
    })().catch(() => {});

    // A dead connection can take a long time to report closing, so drop one that stops answering pings.
    const pinger = setInterval(() => {
      if (!configs) return;
      if (!pinged) {
        pinged = now();
        write(SYNC, new Uint8Array(0));
      } else if (now() - pinged > PING_LOST) {
        drop();
      }
    }, PING_EVERY);

    link = {
      send: write,
      sendLossy: (kind, body) => void datagrams.write(message(kind, body)).catch(() => {}),
      drop,
      decoding: () => (decoder.state === "configured" ? decoder.decodeQueueSize : 0),
      outOfOrder: () => waiting.size,
    };
    // Release keys and buttons held when the last connection dropped, since their release may never have arrived.
    for (const code of stale) key(code, 0);
    for (const button of staleButtons) write(BUTTON, new Uint8Array([button, 0]));
    stale.clear();
    staleButtons.clear();

    await transport.closed.catch(() => {});
    over = true;
    link = undefined;
    clearInterval(pinger);
    for (const code of held) stale.add(code);
    for (const button of pressed) staleButtons.add(button);
    held.clear();
    pressed.clear();
    try {
      decoder.close();
    } catch {}
    return final;
  }

  const held = new Set<number>();
  const pressed = new Set<number>();
  const stale = new Set<number>();
  const staleButtons = new Set<number>();
  function key(code: number, down: number) {
    const body = new Uint8Array(3);
    new DataView(body.buffer).setUint16(0, code, true);
    body[2] = down;
    send(KEY, body);
  }

  function end(why?: ViewEnd) {
    if (ended) return;
    removeListeners();
    ended = true;
    link?.drop();
    finish(why);
  }

  void (async () => {
    for (let tries = 0; !ended; tries++) {
      const began = now();
      const final = await connect();
      if (ended) return;
      if (final && [401, 403, 404, 409].includes(final.code)) return end(final);
      if (options.reconnect === false) return end(final ?? { code: 0, reason: "lost the connection to the sandbox's node" });
      if (now() - began > 10_000) tries = 0;
      totals.reconnects++;
      is("reconnecting");
      await new Promise((resolve) => setTimeout(resolve, AGAIN[Math.min(tries, AGAIN.length - 1)]));
    }
  })();

  const position = (event: MouseEvent) => {
    const box = canvas.getBoundingClientRect();
    const scale = (at: number, shown: number, real: number) => Math.max(0, Math.min(real - 1, Math.round((at / shown) * real)));
    return numbers(scale(event.clientX - box.left, box.width, width), scale(event.clientY - box.top, box.height, height));
  };
  const buttons = [1, 2, 3];
  let wheel = [0, 0];
  const listeners: [string, (event: never) => void][] = options.readOnly
    ? []
    : [
        // Only the latest position matters, so pointer moves go unqueued and may be dropped.
        ["pointermove", (event: PointerEvent) => width && link?.sendLossy(POINTER, position(event))],
        ["pointerdown", (event: PointerEvent) => {
          canvas.focus();
          canvas.setPointerCapture(event.pointerId);
          const button = buttons[event.button];
          if (!width || button === undefined) return;
          pressed.add(button);
          send(POINTER, position(event));
          send(BUTTON, new Uint8Array([button, 1]));
        }],
        ["pointerup", (event: PointerEvent) => {
          const button = buttons[event.button];
          if (!width || button === undefined) return;
          pressed.delete(button);
          send(POINTER, position(event));
          send(BUTTON, new Uint8Array([button, 0]));
        }],
        ["wheel", (event: WheelEvent) => {
          event.preventDefault();
          // A notch is about 100 pixels; smooth wheels send less at a time.
          const unit = event.deltaMode === 0 ? 100 : event.deltaMode === 1 ? 3 : 1;
          wheel = [wheel[0]! + event.deltaX / unit, wheel[1]! + event.deltaY / unit];
          const whole = wheel.map(Math.trunc) as [number, number];
          if (whole[0] === 0 && whole[1] === 0) return;
          wheel = [wheel[0]! - whole[0], wheel[1]! - whole[1]];
          send(WHEEL, numbers(whole[0], whole[1]));
        }],
        ["keydown", (event: KeyboardEvent) => typed(event, 1)],
        ["keyup", (event: KeyboardEvent) => typed(event, 0)],
        ["contextmenu", (event: Event) => event.preventDefault()],
        ["blur", release],
      ];
  // Shift+Insert pastes in terminals as well as wherever Control+V does, and Control+V means something else in a terminal.
  // Held modifiers are released first and pressed again after.
  function pasteText(text: string) {
    if (!text) return;
    send(CLIPBOARD, new TextEncoder().encode(text));
    totals.pastes++;
    const modifiers = ["ControlLeft", "ControlRight", "MetaLeft", "MetaRight", "AltLeft", "AltRight", "ShiftLeft", "ShiftRight"].map((name) => KEYS[name]!);
    const down = modifiers.filter((code) => held.has(code));
    for (const code of down) key(code, 0);
    const [shift, insert] = [KEYS.ShiftLeft!, KEYS.Insert!];
    key(shift, 1), key(insert, 1), key(insert, 0), key(shift, 0);
    for (const code of down) key(code, 1);
  }
  function paste(event: ClipboardEvent) {
    if (document.activeElement !== canvas) return;
    event.preventDefault();
    pasteText(event.clipboardData?.getData("text/plain") ?? "");
  }
  // The canvas never sees a key released while it lacks focus, so release every held key when focus leaves.
  function release() {
    for (const code of [...held]) press(code, 0);
  }
  function press(code: number, down: number) {
    if (down) held.add(code);
    else held.delete(code);
    key(code, down);
  }
  function typed(event: KeyboardEvent, down: number) {
    const code = KEYS[event.code];
    if (code === undefined) return;
    // Paste is left to the browser, which turns it into a paste event.
    if ((event.ctrlKey || event.metaKey) && event.code === "KeyV") return;
    event.preventDefault();
    press(code, down);
  }
  canvas.tabIndex = canvas.tabIndex < 0 ? 0 : canvas.tabIndex;
  canvas.style.touchAction = "none";
  for (const [name, listener] of listeners) canvas.addEventListener(name, listener as EventListener, { passive: false });
  // Browsers differ in where they report a paste when no text field has focus, so listen on the document.
  if (!options.readOnly) {
    window.addEventListener("blur", release);
    document.addEventListener("paste", paste);
  }
  function removeListeners() {
    release();
    window.removeEventListener("blur", release);
    document.removeEventListener("paste", paste);
    for (const [name, listener] of listeners) canvas.removeEventListener(name, listener as EventListener);
  }

  return {
    get width() {
      return width;
    },
    get height() {
      return height;
    },
    get state() {
      return state;
    },
    closed,
    stats: () => ({ ...totals, decoding: link?.decoding() ?? 0, outOfOrder: link?.outOfOrder() ?? 0 }),
    type: (text: string) => send(TEXT, new TextEncoder().encode(text)),
    setClipboard: (text: string) => send(CLIPBOARD, new TextEncoder().encode(text)),
    paste: pasteText,
    close: () => end(),
  };
}
