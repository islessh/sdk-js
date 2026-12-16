import { ExecError, IslesError } from "./errors.ts";
import type { Connection, ExecResult, Process } from "./exec.ts";
import { script } from "./shell.ts";

/** Options for a command. A runner from `with` applies them to every command it makes. */
export interface CommandOptions {
  /** The working directory. Defaults to the user's home directory. */
  cwd?: string;
  /** Environment variables to set. They override the sandbox's variables. Each `with` layer adds to the previous one. */
  env?: Record<string, string>;
  /** The account to run as, such as `root`. Defaults to the sandbox's default user, which has `sudo`. */
  user?: string;
  /** Resolve with the result when the command fails, instead of throwing `ExecError`. */
  nothrow?: boolean;
  /** Time limit in milliseconds. At the limit the command receives TERM, then KILL 5 seconds later if it is still running. */
  timeout?: number;
  /** Aborting this signal stops the command the same way as `timeout`. */
  signal?: AbortSignal;
}

/** Input for a command's stdin: bytes, text, a stream, or another command's stdout. */
export type Input = string | Uint8Array | Blob | ReadableStream<Uint8Array> | AsyncIterable<string | Uint8Array> | Command;

/**
 * Runs commands with default options. `box.with(...)` returns one. Call it the
 * same way as the sandbox: ``app`npm test` `` or `app(["npm", "test"])`.
 */
export interface Runner {
  (strings: TemplateStringsArray, ...values: unknown[]): Command;
  (argv: string[]): Command;
  /** Make a command from a shell script template. Interpolated values are quoted or escaped for where they sit, and refused where neither is safe. */
  exec(strings: TemplateStringsArray, ...values: unknown[]): Command;
  /** Make a command that runs a program with exactly these arguments, without a shell. */
  exec(argv: string[]): Command;
  /** Returns a runner that adds these defaults to this runner's. Environment variables merge. Other options replace. */
  with(options: CommandOptions): Runner;
}

const KILL_AFTER_MS = 5000;
/** Feeding stdin waits while more than this is queued on the connection. */
const MAX_BACKLOG = 1 << 20;

function layer(base: CommandOptions, over: CommandOptions): CommandOptions {
  return { ...base, ...over, env: { ...base.env, ...over.env } };
}

/** @internal */
export function command(connection: Connection, first: TemplateStringsArray | string[], values: unknown[], options: CommandOptions): Command {
  if ("raw" in first) {
    const source = script(first as TemplateStringsArray, values);
    return new Command(connection, ["sh", "-c", "--", source], source, options);
  }
  if (first.length === 0 || !first.every((part) => typeof part === "string")) throw new IslesError("invalid", "a command is a template or a non-empty array of strings");
  return new Command(connection, first, first.join(" "), options);
}

/** @internal */
export function runner(connection: Connection, options: CommandOptions): Runner {
  const exec = (first: TemplateStringsArray | string[], ...values: unknown[]) => command(connection, first, values, options);
  return Object.assign(exec, { exec, with: (more: CommandOptions) => runner(connection, layer(options, more)) }) as Runner;
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

const encoder = new TextEncoder();

function encoded(piece: string | Uint8Array): Uint8Array {
  return typeof piece === "string" ? encoder.encode(piece) : piece;
}

/** Stdin, read one chunk at a time. `cancel` releases the input. */
interface Source {
  next(): Promise<Uint8Array | undefined>;
  cancel(): void;
}

function line(text: string): string {
  return text.endsWith("\r") ? text.slice(0, -1) : text;
}

/**
 * A command in a sandbox. It starts when it is first awaited or its output is
 * first read. It runs once: awaiting it again returns the same result. Set
 * options before it starts.
 *
 *     const pkg = await box`cat package.json`.cwd("/home/user/app").json();
 */
export class Command implements PromiseLike<ExecResult> {
  readonly #connection: Connection;
  readonly #argv: string[];
  readonly #label: string;
  readonly #options: CommandOptions;
  #input: Input | undefined;
  #onStdout: ((chunk: Uint8Array) => void) | undefined;
  #onStderr: ((chunk: Uint8Array) => void) | undefined;
  #result: Promise<ExecResult> | undefined;
  #process: Process | undefined;
  #pendingKill: number | undefined;
  #stopped: string | undefined;
  #grace: ReturnType<typeof setTimeout> | undefined;
  #stdout: Uint8Array[] = [];
  #ended = false;
  #waiting: (() => void)[] = [];

  /** @internal */
  constructor(connection: Connection, argv: string[], label: string, options: CommandOptions = {}) {
    this.#connection = connection;
    this.#argv = argv;
    this.#label = label;
    this.#options = { ...options, env: { ...options.env } };
  }

  #change(method: string): void {
    if (this.#result) throw new IslesError("started", `the command has started: call .${method}() before awaiting it or reading its output`);
  }

  /** Set environment variables for this command. They override the sandbox's variables and the ones from `with`. */
  env(vars: Record<string, string>): this {
    this.#change("env");
    this.#options.env = { ...this.#options.env, ...vars };
    return this;
  }

  /** Run in this directory. */
  cwd(dir: string): this {
    this.#change("cwd");
    this.#options.cwd = dir;
    return this;
  }

  /** Run as this account, such as `root`. */
  user(name: string): this {
    this.#change("user");
    this.#options.user = name;
    return this;
  }

  /**
   * Write this input to the command's stdin, then close stdin. Another
   * command's stdout streams in as that command writes it. If that command
   * fails, this command fails with the same error. If this command exits
   * before it reads all the input, a stream is cancelled and an input command
   * receives TERM.
   */
  stdin(input: Input): this {
    this.#change("stdin");
    this.#input = input;
    return this;
  }

  /** Resolve with the result even if the command fails, instead of throwing `ExecError`. `nothrow(false)` restores throwing. */
  nothrow(on = true): this {
    this.#change("nothrow");
    this.#options.nothrow = on;
    return this;
  }

  /** Stop the command after this many milliseconds: TERM, then KILL 5 seconds later. A command stopped this way fails. */
  timeout(ms: number): this {
    this.#change("timeout");
    this.#options.timeout = ms;
    return this;
  }

  /** Stop the command when this signal aborts, the same way as `timeout`. If the signal is already aborted, the command does not start. */
  signal(signal: AbortSignal): this {
    this.#change("signal");
    this.#options.signal = signal;
    return this;
  }

  /** Call this listener with each stdout chunk as it arrives. The result still contains all of stdout. */
  onStdout(listener: (chunk: Uint8Array) => void): this {
    this.#change("onStdout");
    this.#onStdout = listener;
    return this;
  }

  /** Call this listener with each stderr chunk as it arrives. The result still contains all of stderr. */
  onStderr(listener: (chunk: Uint8Array) => void): this {
    this.#change("onStderr");
    this.#onStderr = listener;
    return this;
  }

  /** Send a signal to the command's process group: 15 is TERM, 9 is KILL, 2 is INT. Does nothing after the command exits. */
  kill(signal = 15): void {
    if (!this.#result) throw new IslesError("not_started", "the command has not started: await it or read its output first");
    if (this.#ended) return;
    if (this.#process) this.#process.kill(signal);
    else this.#pendingKill = signal;
  }

  #stop(reason: string): void {
    if (this.#ended) return;
    this.#stopped ??= reason;
    this.kill(15);
    this.#grace ??= setTimeout(() => this.kill(9), KILL_AFTER_MS);
  }

  #wake(): void {
    const waiting = this.#waiting;
    this.#waiting = [];
    for (const resolve of waiting) resolve();
  }

  #start(): Promise<ExecResult> {
    if (!this.#result) {
      this.#result = this.#run();
      this.#result.catch(() => {});
    }
    return this.#result;
  }

  async #run(): Promise<ExecResult> {
    const { env, cwd, user, nothrow, timeout, signal } = this.#options;
    const aborted = () => this.#stop("was aborted");
    const stderr: string[] = [];
    const decoder = new TextDecoder();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      signal?.throwIfAborted();
      signal?.addEventListener("abort", aborted, { once: true });
      if (timeout !== undefined) timer = setTimeout(() => this.#stop(`timed out after ${timeout} ms`), timeout);
      const process = await this.#connection.spawn(this.#argv, {
        env,
        cwd,
        user,
        stdin: this.#input !== undefined,
        onStdout: (chunk) => {
          this.#stdout.push(chunk);
          this.#wake();
          this.#onStdout?.(chunk);
        },
        onStderr: (chunk) => {
          stderr.push(decoder.decode(chunk, { stream: true }));
          this.#onStderr?.(chunk);
        },
      });
      this.#process = process;
      if (this.#pendingKill !== undefined) process.kill(this.#pendingKill);
      const fed = this.#input === undefined ? undefined : this.#feed(process, this.#input);
      const exit = await process.exited;
      const failure = await fed;
      if (failure !== undefined) throw failure;
      const result: ExecResult = {
        ...exit,
        stdout: new TextDecoder().decode(concat(this.#stdout)),
        stderr: stderr.join("") + decoder.decode(),
        ok: exit.code === 0 && this.#stopped === undefined,
      };
      if (!result.ok && !nothrow) throw new ExecError(this.#label, result, this.#stopped);
      return result;
    } finally {
      clearTimeout(timer);
      clearTimeout(this.#grace);
      signal?.removeEventListener("abort", aborted);
      this.#ended = true;
      this.#wake();
    }
  }

  /** Stop a command whose output is no longer read. */
  #abandon(): void {
    if (this.#result && !this.#ended) this.kill();
  }

  /**
   * Resolves to the input's error, if any. Ends when the process exits, even
   * if the input has more data or is waiting for more.
   */
  async #feed(process: Process, input: Input): Promise<unknown> {
    const exited = process.exited.then(
      () => undefined,
      () => undefined,
    );
    let source: Source | undefined;
    try {
      source = this.#source(input);
      for (;;) {
        const next = source.next();
        next.catch(() => {});
        const piece = await Promise.race([next, exited]);
        if (piece === undefined || process.done) return undefined;
        if (piece.length > 0) process.write(piece);
        while (this.#connection.backlog() > MAX_BACKLOG && !process.done) await new Promise((resolve) => setTimeout(resolve, 5));
      }
    } catch (error) {
      return error;
    } finally {
      source?.cancel();
      process.closeStdin();
    }
  }

  #source(input: Input): Source {
    if (typeof input === "string" || input instanceof Uint8Array) {
      let piece: Uint8Array | undefined = encoded(input);
      return {
        next: async () => {
          const only = piece;
          piece = undefined;
          return only;
        },
        cancel: () => {},
      };
    }
    if (input instanceof Command) {
      const chunks = input.#chunks();
      return {
        next: async () => {
          const read = await chunks.next();
          if (!read.done) return read.value;
          await input;
          return undefined;
        },
        cancel: () => input.#abandon(),
      };
    }
    if (input instanceof Blob || "getReader" in input) {
      const reader = (input instanceof Blob ? input.stream() : input).getReader();
      return {
        next: async () => (await reader.read()).value,
        cancel: () => void reader.cancel().catch(() => {}),
      };
    }
    const iterator = input[Symbol.asyncIterator]();
    return {
      next: async () => {
        const read = await iterator.next();
        return read.done ? undefined : encoded(read.value);
      },
      cancel: () => void (async () => void (await iterator.return?.()))().catch(() => {}),
    };
  }

  async *#chunks(): AsyncGenerator<Uint8Array> {
    void this.#start();
    for (let at = 0; ; ) {
      while (at < this.#stdout.length) yield this.#stdout[at++]!;
      if (this.#ended) return;
      await new Promise<void>((resolve) => this.#waiting.push(resolve));
    }
  }

  /** Start the command if it has not started, and wait for its result. */
  then<A = ExecResult, B = never>(
    onfulfilled?: ((value: ExecResult) => A | PromiseLike<A>) | null,
    onrejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
  ): Promise<A | B> {
    return this.#start().then(onfulfilled, onrejected);
  }

  /** Stdout as text, without the trailing newline. */
  async text(): Promise<string> {
    return (await this).stdout.replace(/\r?\n$/, "");
  }

  /** Stdout parsed as JSON. */
  async json<T = any>(): Promise<T> {
    return JSON.parse((await this).stdout) as T;
  }

  /** Stdout as bytes, exactly as the command wrote them. */
  async bytes(): Promise<Uint8Array> {
    await this;
    return concat(this.#stdout);
  }

  /**
   * Stdout line by line as the lines arrive, without line endings. Leaving
   * the loop early stops the command with TERM. A failed command throws
   * `ExecError` after the last line, unless it has `nothrow`.
   *
   *     for await (const line of box`tail -f /var/log/app.log`.lines()) { ... }
   */
  async *lines(): AsyncGenerator<string, void, undefined> {
    const decoder = new TextDecoder();
    let rest = "";
    try {
      for await (const chunk of this.#chunks()) {
        rest += decoder.decode(chunk, { stream: true });
        const lines = rest.split("\n");
        rest = lines.pop() ?? "";
        for (const text of lines) yield line(text);
      }
      rest += decoder.decode();
    } finally {
      this.#abandon();
    }
    if (rest) yield line(rest);
    await this;
  }
}
