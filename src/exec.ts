// Processes in a sandbox, over one WebSocket to the sandbox's node.
//
// The connection carries any number of processes at once. Processes belong to the
// sandbox, not to the connection: if the connection drops, they keep running, and
// this reconnects and picks their output up from where it stopped.

import { IslesError } from "./errors.ts";

/** Options for `spawn`. */
export interface SpawnOptions {
  /** Environment variables to set. They override the sandbox's variables. */
  env?: Record<string, string>;
  /** The working directory. Defaults to the user's home directory. */
  cwd?: string;
  /** The account to run as, such as `root`. Defaults to the sandbox's default user, which has `sudo`. */
  user?: string;
  /** Keep stdin open for `write`. Otherwise the process reads /dev/null. */
  stdin?: boolean;
  /** Called with each stdout chunk as it arrives. */
  onStdout?: (chunk: Uint8Array) => void;
  /** Called with each stderr chunk as it arrives. */
  onStderr?: (chunk: Uint8Array) => void;
}

/** How a process ended. */
export interface Exit {
  /** Exit status, or -1 if a signal killed the process. */
  code: number;
  /** The signal that killed it, or 0. */
  signal: number;
}

/** The result of a finished command. */
export interface ExecResult extends Exit {
  /** The command's stdout as UTF-8 text. */
  stdout: string;
  /** The command's stderr as UTF-8 text. */
  stderr: string;
  /** True if the command exited with 0, did not time out and was not aborted. */
  ok: boolean;
}

/** A node's address and the sandbox's token for that node. */
export interface NodeAccess {
  /** The node's HTTPS address. */
  url: string;
  /** The token for this sandbox on the node. `console.log` of the object does not print it. */
  token: string;
}

const STDOUT = 1;
const RECONNECT_TRIES = 5;
/** How long the connection stays open with nothing running on it. */
const IDLE_MS = 100;
/** Stdin chunk size. The node rejects messages over 1 MiB. */
const STDIN_CHUNK = 64 << 10;
/** The most a message from the node may hold. The node sends output in chunks far smaller than this. */
const MAX_MESSAGE = 1 << 20;

/**
 * Open the WebSocket with the token in a header. A browser cannot set headers
 * on a WebSocket, so there, and in Deno, the token goes in the URL instead.
 */
function open(access: NodeAccess): WebSocket {
  const url = `${access.url.replace(/^http/, "ws")}/v1/exec`;
  const scope = globalThis as { process?: { versions?: { node?: string } }; Deno?: unknown; document?: unknown };
  if (!scope.process?.versions?.node || scope.Deno || scope.document) return new WebSocket(`${url}?token=${encodeURIComponent(access.token)}`);
  const WithHeaders = WebSocket as unknown as new (url: string, options: { headers: Record<string, string> }) => WebSocket;
  return new WithHeaders(url, { headers: { authorization: `Bearer ${access.token}` } });
}

/** A process running in a sandbox, from `spawn` or `attach`. */
export class Process {
  /** The process's ID in the sandbox. Pass it to `attach` from anywhere to follow it. */
  processId = 0;
  /** The sequence number of the last output event received. Reattaching continues after it. */
  lastSeq = 0;
  /** Resolves when the process exits. Rejects if the SDK can no longer follow the process. */
  readonly exited: Promise<Exit>;
  /** @internal */ settle!: (exit: Exit) => void;
  /** @internal */ fail!: (error: Error) => void;
  /** @internal */ started!: () => void;
  /** @internal */ readonly ready: Promise<void>;
  /** @internal */ done = false;
  /** @internal */ readonly options: SpawnOptions;
  /** @internal */ readonly id: number;
  readonly #connection: Connection;

  /** @internal */
  constructor(connection: Connection, id: number, options: SpawnOptions) {
    this.#connection = connection;
    this.id = id;
    this.options = options;
    this.exited = new Promise<Exit>((resolve, reject) => {
      this.settle = resolve;
      this.fail = reject;
    });
    this.ready = new Promise<void>((resolve) => (this.started = resolve));
    // Failures reach callers that await `exited`. A rejection nobody awaits
    // yet is not an unhandled error.
    this.exited.catch(() => {});
  }

  /** Send bytes to the process's stdin. Needs `stdin: true` at spawn. */
  write(data: string | Uint8Array): void {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    for (let at = 0; at === 0 || at < bytes.length; at += STDIN_CHUNK) {
      const piece = bytes.subarray(at, at + STDIN_CHUNK);
      const frame = new Uint8Array(4 + piece.length);
      new DataView(frame.buffer).setUint32(0, this.id);
      frame.set(piece, 4);
      this.#connection.send(frame);
    }
  }

  /** Close the process's stdin. The process then reads end of file. */
  closeStdin(): void {
    this.#connection.send(JSON.stringify({ op: "close_stdin", id: this.id }));
  }

  /** Send a signal to the process's process group: 15 is TERM, 9 is KILL, 2 is INT. */
  kill(signal = 15): void {
    this.#connection.send(JSON.stringify({ op: "signal", id: this.id, signal }));
  }

  /** Stop following the process. It keeps running in the sandbox. */
  detach(): void {
    this.#connection.forget(this, new IslesError("detached", "detached from the process"));
  }
}

export class Connection {
  readonly #access: (refresh: boolean) => Promise<NodeAccess>;
  #socket: WebSocket | undefined;
  #opening: Promise<WebSocket> | undefined;
  #processes = new Map<number, Process>();
  #nextId = 1;
  #idle: ReturnType<typeof setTimeout> | undefined;
  #closed = false;

  constructor(access: (refresh: boolean) => Promise<NodeAccess>) {
    this.#access = access;
  }

  async spawn(argv: string[], options: SpawnOptions = {}): Promise<Process> {
    const { env = {}, cwd = "", stdin = false, user = "" } = options;
    return this.#begin(options, (id) => ({ op: "spawn", id, argv, env, cwd, stdin, user }));
  }

  /** Follow a process that is already running, from output event `fromSeq` on. */
  async attach(processId: number, fromSeq = 0, options: SpawnOptions = {}): Promise<Process> {
    return this.#begin(options, (id) => ({ op: "attach", id, process: processId, from_seq: fromSeq }));
  }

  async #begin(options: SpawnOptions, message: (id: number) => object): Promise<Process> {
    const process = new Process(this, this.#nextId++, options);
    this.#processes.set(process.id, process);
    clearTimeout(this.#idle);
    try {
      (await this.#open()).send(JSON.stringify(message(process.id)));
    } catch (error) {
      this.forget(process, error as Error);
    }
    // Resolves once the node confirms the start, or rejects with the node's error.
    await Promise.race([process.ready, process.exited]);
    return process;
  }

  /** @internal */
  send(data: string | Uint8Array): void {
    if (this.#socket?.readyState === WebSocket.OPEN) this.#socket.send(data);
  }

  /** @internal Bytes sent but not yet handed to the network. */
  backlog(): number {
    return this.#socket?.bufferedAmount ?? 0;
  }

  /** @internal */
  forget(process: Process, error?: Error): void {
    if (process.done) return;
    process.done = true;
    if (error) process.fail(error);
    this.#processes.delete(process.id);
    if (this.#processes.size === 0) {
      clearTimeout(this.#idle);
      this.#idle = setTimeout(() => this.#shut(), IDLE_MS);
    }
  }

  /** Close the connection. Processes keep running in the sandbox. */
  close(): void {
    this.#closed = true;
    for (const process of [...this.#processes.values()]) {
      this.forget(process, new IslesError("closed", "the connection is closed"));
    }
    this.#shut();
  }

  #shut(): void {
    clearTimeout(this.#idle);
    if (this.#processes.size > 0) return;
    const socket = this.#socket;
    this.#socket = undefined;
    this.#opening = undefined;
    socket?.close();
  }

  #open(): Promise<WebSocket> {
    this.#closed = false;
    this.#opening ??= this.#connect().catch((error) => {
      this.#opening = undefined;
      throw error;
    });
    return this.#opening;
  }

  async #connect(): Promise<WebSocket> {
    let last: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      // The second attempt asks for a fresh token, in case the first was stale.
      const access = await this.#access(attempt > 0);
      try {
        const socket = await new Promise<WebSocket>((resolve, reject) => {
          const socket = open(access);
          socket.binaryType = "arraybuffer";
          socket.onopen = () => resolve(socket);
          socket.onerror = () => reject(new IslesError("unreachable", "could not connect to the sandbox's node"));
        });
        socket.onmessage = (event) => {
          if (!this.#receive(event.data)) this.#unreadable(socket);
        };
        socket.onerror = null;
        socket.onclose = () => this.#lost(socket);
        this.#socket = socket;
        return socket;
      } catch (error) {
        last = error;
      }
    }
    throw last;
  }

  /** Fail every process after a message the SDK cannot read. Reconnecting would only receive it again. */
  #unreadable(socket: WebSocket): void {
    if (this.#socket !== socket) return;
    this.#socket = undefined;
    this.#opening = undefined;
    socket.close();
    const error = new IslesError("invalid_response", "the sandbox's node sent a message the SDK cannot read");
    for (const process of [...this.#processes.values()]) this.forget(process, error);
  }

  /** Returns false for a message that is too large or malformed. */
  #receive(data: unknown): boolean {
    if (typeof data === "string") {
      let event: { ev?: string; id?: number; process?: number; code?: number; signal?: number; message?: string } | null;
      if (data.length > MAX_MESSAGE) return false;
      try {
        event = JSON.parse(data);
      } catch {
        return false;
      }
      if (typeof event !== "object" || event === null) return false;
      const process = this.#processes.get(event.id ?? 0);
      if (!process) return true;
      if (event.ev === "started") {
        process.processId = event.process ?? 0;
        process.started();
      } else if (event.ev === "exit") {
        process.settle({ code: event.code ?? 0, signal: event.signal ?? 0 });
        this.forget(process);
      } else if (event.ev === "error") {
        this.forget(process, new IslesError("exec_failed", event.message ?? "the node could not run the process"));
      }
      return true;
    }
    if (!(data instanceof ArrayBuffer) || data.byteLength > MAX_MESSAGE) return false;
    const frame = new Uint8Array(data);
    if (frame.length < 13) return true;
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    const process = this.#processes.get(view.getUint32(0));
    if (!process) return true;
    process.lastSeq = Number(view.getBigUint64(5));
    const chunk = frame.subarray(13);
    if (frame[4] === STDOUT) process.options.onStdout?.(chunk);
    else process.options.onStderr?.(chunk);
    return true;
  }

  /** Reconnect after the connection drops and resume following the running processes. */
  async #lost(socket: WebSocket): Promise<void> {
    if (this.#socket !== socket) return;
    this.#socket = undefined;
    this.#opening = undefined;
    if (this.#closed || this.#processes.size === 0) return;

    let failure: unknown;
    for (let attempt = 0; attempt < RECONNECT_TRIES; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 200 * 2 ** attempt));
      if (this.#closed) return;
      try {
        const fresh = await this.#open();
        for (const process of this.#processes.values()) {
          if (process.processId) {
            fresh.send(JSON.stringify({ op: "attach", id: process.id, process: process.processId, from_seq: process.lastSeq + 1 }));
          } else {
            // It was never confirmed as started, so it cannot be found again.
            this.forget(process, new IslesError("unreachable", "the connection dropped while the process was starting"));
          }
        }
        return;
      } catch (error) {
        failure = error;
      }
    }
    const error = failure instanceof Error ? failure : new IslesError("unreachable", "lost the connection to the sandbox's node");
    for (const process of [...this.#processes.values()]) this.forget(process, error);
  }
}
