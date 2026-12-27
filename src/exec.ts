import { IslesError } from "./errors.ts";

export interface NodeAccess {
  url: string;
  token: string;
}
/** How a process ended. */
export interface Exit {
  /** The exit code, or -1 if a signal killed the process. */
  code: number;
  /** The number of the signal that killed the process, or 0. */
  signal: number;
}
/** The result of a finished command. */
export interface ExecResult extends Exit {
  /** Everything the command wrote to stdout, including the trailing newline. */
  stdout: string;
  /** Everything the command wrote to stderr, including the trailing newline. */
  stderr: string;
  /** True if the exit code is 0 and no `timeout` or `signal` stopped the command. */
  ok: boolean;
}
/** Settings for a process that you start with `Sandbox.spawn()`. */
export interface SpawnOptions {
  /** Environment variables to set. They replace variables with the same name from the sandbox. */
  env?: Record<string, string>;
  /** The directory to run in. The default is the user's home directory, and a relative path starts there. */
  cwd?: string;
  /**
   * The Linux user to run as, such as `root`. The default is `user`, who can run `sudo` without a
   * password.
   */
  user?: string;
  /** Keep stdin open, so that you can send input with `Process.write()`. By default, stdin is empty. */
  stdin?: boolean;
  /** Called with each chunk of stdout as it arrives. */
  onStdout?: (chunk: Uint8Array) => void;
  /** Called with each chunk of stderr as it arrives. */
  onStderr?: (chunk: Uint8Array) => void;
  /**
   * Called if the sandbox could not pass your input to the process, for example because its stdin
   * is closed.
   */
  onStdinRefused?: (error: IslesError) => void;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { resolve, reject, promise };
}

/**
 * A process in a sandbox that `Sandbox.spawn()` started or `Sandbox.attach()` follows. It keeps
 * running if your program exits. If the connection drops, the SDK reconnects and continues from the
 * last output it received.
 */
export class Process {
  /**
   * A number that the SDK uses for this process on its own connection. To attach to the process
   * later, use `processId`.
   */
  readonly id: number;
  /** The settings you passed to `Sandbox.spawn()` or `Sandbox.attach()`. */
  readonly options: SpawnOptions;
  readonly #connection: Connection;
  readonly #exit = deferred<Exit>();
  readonly #started = deferred<void>();
  /**
   * Resolves with the exit code and signal when the process ends. Rejects with `IslesError` if the
   * SDK stops following the process first, for example with the code `detached` after you call
   * `detach()`.
   */
  readonly exited = this.#exit.promise;
  /**
   * Resolves once the process has started. `Sandbox.spawn()` and `Sandbox.attach()` already wait
   * for this.
   */
  readonly ready = this.#started.promise;
  #cursor: number;
  #process = 0;
  #done = false;
  #closed = false;
  #refused?: IslesError;

  constructor(owner: Connection, id: number, from: number, options: SpawnOptions) {
    this.#connection = owner;
    this.id = id;
    this.options = options;
    this.#cursor = from;
    this.exited.catch(() => {});
  }

  /**
   * The number of the last chunk of output received. To continue after it later, pass `lastSeq + 1`
   * to `Sandbox.attach()`.
   */
  get lastSeq() {
    return this.#cursor - 1;
  }
  /**
   * The process's ID in the sandbox. Any program can pass it to `Sandbox.attach()` to follow the
   * process. It is not the Linux PID.
   */
  get processId() {
    return this.#process;
  }
  /** True once the process has exited or the SDK has stopped following it. */
  get done() {
    return this.#done;
  }

  /**
   * Write text or bytes to the process's stdin. Only works if the process was started with
   * `stdin: true`. Throws `stdin_closed` after `closeStdin()` or once the process has exited.
   */
  write(data: string | Uint8Array) {
    if (this.#refused) throw this.#refused;
    if (this.#closed || this.#done) throw new IslesError("stdin_closed", "stdin is closed");
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    for (let cursor = 0; cursor < bytes.length; cursor += 65536) {
      const chunk = bytes.subarray(cursor, cursor + 65536);
      const frame = new Uint8Array(4 + chunk.byteLength);
      new DataView(frame.buffer).setUint32(0, this.id);
      frame.set(chunk, 4);
      this.#connection.input(frame);
    }
  }
  /** Close the process's stdin, so that the process reads end of file. */
  closeStdin() {
    if (this.#closed || this.#done) return;
    this.#closed = true;
    this.#connection.control({ op: "close_stdin", id: this.id });
  }
  /**
   * Send a signal to the process and the child processes in its process group: 15 is TERM (the
   * default), 9 is KILL and 2 is INT. Does nothing after the process exits.
   */
  kill(signal = 15) {
    if (!this.#done) this.#connection.control({ op: "signal", id: this.id, signal });
  }
  /**
   * Stop following the process and leave it running in the sandbox. `exited` then rejects with the
   * code `detached`. To follow the process again, pass its `processId` to `Sandbox.attach()`.
   */
  detach() {
    this.finish(new IslesError("detached", "detached from process"));
  }

  /** @internal */
  started(id: number) {
    if (!Number.isSafeInteger(id) || id <= 0 || (this.#process && this.#process !== id)) {
      throw new IslesError("invalid_response", "unexpected process identifier");
    }
    this.#process = id;
    this.#started.resolve();
  }

  /** @internal */
  output(channel: number, seq: number, bytes: Uint8Array) {
    if (seq < this.#cursor) return;
    this.#cursor = seq + 1;
    const emit = channel === 1 ? this.options.onStdout : this.options.onStderr;
    emit?.(bytes);
  }

  /** @internal */
  refused(error: IslesError) {
    this.#refused = error;
    this.#closed = true;
    this.options.onStdinRefused?.(error);
  }

  /** @internal */
  finish(result: Error | Exit) {
    if (this.#done) return;
    this.#done = true;
    this.#connection.forget(this.id);
    if (result instanceof Error) {
      this.#started.reject(result);
      this.#exit.reject(result);
    } else {
      this.#started.resolve();
      this.#exit.resolve(result);
    }
  }
}

function open({ url, token }: NodeAccess) {
  const endpoint = url.replace(/^http/, "ws") + "/v1/exec";
  const scope = globalThis as {
    process?: { versions?: { node?: string } };
    Deno?: unknown;
    document?: unknown;
  };
  if (scope.process?.versions?.node && !scope.Deno && !scope.document) {
    const Socket = WebSocket as unknown as new (
      url: string,
      options: { headers: Record<string, string> },
    ) => WebSocket;
    return new Socket(endpoint, { headers: { authorization: "Bearer " + token } });
  }
  return new WebSocket(endpoint + "?token=" + encodeURIComponent(token));
}

const lost = () => new IslesError("unreachable", "lost the connection to the sandbox");
const invalid = () => new IslesError("invalid_response", "malformed process event");
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Stream {
  process: Process;
  request?: object;
  controls: string[];
}

export class Connection {
  readonly #access: (force: boolean) => Promise<NodeAccess>;
  readonly #streams = new Map<number, Stream>();
  #next = 0;
  #epoch = 0;
  #socket?: WebSocket;
  #attempt?: WebSocket;
  #connecting = false;
  #idle?: ReturnType<typeof setTimeout>;

  constructor(access: (force: boolean) => Promise<NodeAccess>) {
    this.#access = access;
  }

  spawn(argv: string[], options: SpawnOptions = {}) {
    const { env, cwd, user, stdin } = options;
    return this.#begin({ op: "spawn", argv, env, cwd, user, stdin }, 0, options);
  }

  attach(process: number, from = 0, options: SpawnOptions = {}) {
    return this.#begin({ op: "attach", process, from_seq: from }, from, options);
  }

  async #begin(request: object, from: number, options: SpawnOptions): Promise<Process> {
    clearTimeout(this.#idle);
    do {
      this.#next = (this.#next % 0xffff_ffff) + 1;
    } while (this.#streams.has(this.#next));
    const process = new Process(this, this.#next, from, options);
    const stream = { process, request: { ...request, id: process.id }, controls: [] };
    this.#streams.set(process.id, stream);
    if (this.#socket?.readyState === WebSocket.OPEN) this.#subscribe(this.#socket, stream);
    else this.#connect(false);
    await process.ready;
    return process;
  }

  #subscribe(socket: WebSocket, stream: Stream) {
    const { process } = stream;
    try {
      socket.send(
        JSON.stringify(
          stream.request ?? {
            op: "attach",
            id: process.id,
            process: process.processId,
            from_seq: process.lastSeq + 1,
          },
        ),
      );
      stream.request = undefined;
      for (const control of stream.controls.splice(0)) socket.send(control);
    } catch {
      process.finish(lost());
    }
  }

  backlog() {
    return this.#socket?.bufferedAmount ?? 0;
  }
  input(frame: Uint8Array) {
    if (this.#socket?.readyState !== WebSocket.OPEN) throw lost();
    this.#socket.send(frame);
  }
  control(message: { id: number; op: string; signal?: number }) {
    const encoded = JSON.stringify(message);
    if (this.#socket?.readyState === WebSocket.OPEN) this.#socket.send(encoded);
    else {
      const stream = this.#streams.get(message.id);
      if (!stream) return;
      if (stream.controls.length >= 32) stream.process.finish(lost());
      else stream.controls.push(encoded);
    }
  }

  forget(id: number) {
    this.#streams.delete(id);
    if (!this.#streams.size) this.#idle = setTimeout(() => this.close(), 100);
  }

  close() {
    ++this.#epoch;
    this.#connecting = false;
    for (const { process } of this.#streams.values())
      process.finish(new IslesError("closed", "connection closed"));
    clearTimeout(this.#idle);
    const socket = this.#socket;
    this.#socket = undefined;
    socket?.close();
    this.#attempt?.close();
    this.#attempt = undefined;
  }

  #connect(replay: boolean) {
    if (this.#connecting || !this.#streams.size) return;
    this.#connecting = true;
    void this.#dial(++this.#epoch, replay);
  }

  async #dial(epoch: number, replay: boolean) {
    let failure: Error = lost();
    for (let n = 0; n < (replay ? 5 : 2); n++) {
      if (replay || n) await delay(150 * 2 ** n);
      if (epoch !== this.#epoch) return;
      try {
        const credentials = await this.#access(replay || n !== 0);
        if (epoch !== this.#epoch) return;
        const socket = open(credentials);
        this.#attempt = socket;
        socket.binaryType = "arraybuffer";
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            reject(lost());
            socket.close();
          }, 15_000);
          socket.onopen = () => {
            clearTimeout(timer);
            resolve();
          };
          socket.onerror = socket.onclose = () => {
            clearTimeout(timer);
            reject(lost());
          };
        });
        if (epoch !== this.#epoch) {
          socket.close();
          return;
        }
        this.#connecting = false;
        this.#attempt = undefined;
        this.#socket = socket;
        socket.onerror = null;
        socket.onclose = () => this.#interrupted(socket);
        socket.onmessage = (event) => {
          if (this.#socket !== socket) return;
          try {
            this.#read(event.data);
          } catch {
            this.#fail(invalid());
            this.close();
          }
        };
        for (const stream of this.#streams.values()) this.#subscribe(socket, stream);
        return;
      } catch (cause) {
        if (epoch !== this.#epoch) return;
        this.#attempt?.close();
        this.#attempt = undefined;
        failure = cause instanceof Error ? cause : lost();
        if (failure instanceof IslesError && failure.code !== "unreachable") break;
      }
    }
    if (epoch === this.#epoch) {
      this.#connecting = false;
      this.#fail(failure);
    }
  }

  #fail(error: Error) {
    for (const { process } of this.#streams.values()) process.finish(error);
  }
  #interrupted(socket: WebSocket) {
    if (this.#socket !== socket) return;
    this.#socket = undefined;
    for (const { process, request } of this.#streams.values()) {
      if (!process.processId && !request) process.finish(lost());
    }
    this.#connect(true);
  }

  #read(data: unknown) {
    if (typeof data === "string") {
      if (data.length > 1 << 20) throw invalid();
      const msg = JSON.parse(data);
      if (!msg || !Number.isInteger(msg.id)) throw invalid();
      const process = this.#streams.get(msg.id)?.process;
      if (!process) return;
      switch (msg.ev) {
        case "started":
          return process.started(msg.process);
        case "exit":
          if (!Number.isInteger(msg.code) || !Number.isInteger(msg.signal)) throw invalid();
          return process.finish({ code: msg.code, signal: msg.signal });
        case "error":
          return process.finish(new IslesError(msg.code ?? "exec_failed", msg.message));
        case "stdin_refused":
          return process.refused(new IslesError(msg.code ?? "stdin_closed", msg.message));
        default:
          throw invalid();
      }
    }
    if (!(data instanceof ArrayBuffer) || data.byteLength < 13 || data.byteLength > 1 << 20) throw invalid();
    const view = new DataView(data);
    const stream = this.#streams.get(view.getUint32(0));
    const channel = view.getUint8(4);
    const seq = Number(view.getBigUint64(5));
    if ((channel !== 1 && channel !== 2) || !Number.isSafeInteger(seq)) throw invalid();
    if (!stream) return;
    try {
      stream.process.output(channel, seq, new Uint8Array(data, 13));
    } catch (error) {
      stream.process.finish(error instanceof Error ? error : invalid());
    }
  }
}
