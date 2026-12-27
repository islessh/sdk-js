import { ExecError, IslesError } from "./errors.ts";
import type { Connection, ExecResult, Process } from "./exec.ts";
import { script } from "./shell.ts";

/**
 * Settings for commands. Pass them to `Sandbox.with()`, and every command you run through the
 * object it returns uses them.
 */
export interface CommandOptions {
  /** The directory to run in. The default is the user's home directory, and a relative path starts there. */
  cwd?: string;
  /** Environment variables to set. They replace variables with the same name from the sandbox. */
  env?: Record<string, string>;
  /**
   * The Linux user to run as, such as `root`. The default is `user`, who can run `sudo` without a
   * password.
   */
  user?: string;
  /** Return the result when the command fails, instead of throwing `ExecError`. */
  nothrow?: boolean;
  /**
   * Time limit in milliseconds. There is no limit by default. At the limit, the command gets the
   * TERM signal, then KILL 5 seconds later if it is still running. It then counts as failed.
   */
  timeout?: number;
  /** Stops the command when this `AbortSignal` aborts, in the same way as `timeout`. */
  signal?: AbortSignal;
}

/**
 * What you can send to a command's stdin: text, bytes, a stream, or another command, whose stdout
 * becomes the input.
 */
export type Input = string | Uint8Array | Blob | ReadableStream<Uint8Array> | AsyncIterable<string | Uint8Array> | Command;

/**
 * Runs commands in a sandbox with settings you choose once, such as the working directory. Create
 * one with `Sandbox.with()`, then use it like the sandbox: ``app`npm test` `` or
 * `app(["npm", "test"])`.
 */
export interface Runner {
  /**
   * Make a command from a shell script in a template string, with this runner's settings. It starts
   * when you await it or read its output.
   *
   * The SDK quotes each value you insert, so the shell reads it as text and never runs it as code.
   * It throws `invalid` in places where that is not possible, such as inside a comment.
   */
  (strings: TemplateStringsArray, ...values: unknown[]): Command;
  /**
   * Make a command that runs one program with these arguments, without a shell, with this runner's
   * settings.
   */
  (argv: string[]): Command;
  /**
   * Make a command from a shell script in a template string. ``app.exec`ls` `` is the same as
   * ``app`ls` ``.
   */
  exec(strings: TemplateStringsArray, ...values: unknown[]): Command;
  /**
   * Make a command that runs one program with these arguments, without a shell. `app.exec(["ls"])`
   * is the same as `app(["ls"])`.
   */
  exec(argv: string[]): Command;
  /**
   * Returns a new runner with this runner's settings and the ones you pass. Variables in `env` are
   * added to this runner's. Every other setting you pass replaces this runner's.
   */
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
 * A command in a sandbox. You make one with ``box`npm test` `` or `box(["npm", "test"])`.
 *
 *     const pkg = await box`cat package.json`.cwd("/home/user/app").json();
 *
 * The command starts when you first await it or read its output. It runs only once: awaiting it
 * again gives the same result. Call methods that change it, such as `cwd()`, before it starts.
 *
 * Awaiting it returns an `ExecResult`. A command that fails throws `ExecError`, unless you call
 * `nothrow()`.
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

  /**
   * Set environment variables for this command. They are added to the ones from the sandbox and
   * from `Sandbox.with()`, and replace any with the same name.
   */
  env(vars: Record<string, string>): this {
    this.#change("env");
    this.#options.env = { ...this.#options.env, ...vars };
    return this;
  }

  /**
   * Set the directory this command runs in. The default is the user's home directory, and a
   * relative path starts there.
   */
  cwd(dir: string): this {
    this.#change("cwd");
    this.#options.cwd = dir;
    return this;
  }

  /**
   * Set the Linux user this command runs as, such as `root`. The default is `user`, who can run
   * `sudo` without a password.
   */
  user(name: string): this {
    this.#change("user");
    this.#options.user = name;
    return this;
  }

  /**
   * Send this input to the command's stdin, then close stdin. If you do not call this, stdin is
   * empty.
   *
   * If you pass another command, its stdout becomes the input as it arrives, like a shell pipe. If
   * that command fails, this command throws the same error. If this command exits before it has
   * read all of its input, a command you passed gets the TERM signal and a stream is cancelled.
   */
  stdin(input: Input): this {
    this.#change("stdin");
    this.#input = input;
    return this;
  }

  /**
   * Return the result if the command fails, instead of throwing `ExecError`. `nothrow(false)` makes
   * it throw again.
   */
  nothrow(on = true): this {
    this.#change("nothrow");
    this.#options.nothrow = on;
    return this;
  }

  /**
   * Stop the command if it runs for longer than this many milliseconds. It gets the TERM signal,
   * then KILL 5 seconds later if it is still running. It then counts as failed.
   */
  timeout(ms: number): this {
    this.#change("timeout");
    this.#options.timeout = ms;
    return this;
  }

  /**
   * Stop the command when this `AbortSignal` aborts, in the same way as `timeout()`. If the signal
   * has already aborted, the command does not start, and awaiting it throws the signal's reason.
   */
  signal(signal: AbortSignal): this {
    this.#change("signal");
    this.#options.signal = signal;
    return this;
  }

  /** Call `listener` with each chunk of stdout as it arrives. The result still has all of stdout. */
  onStdout(listener: (chunk: Uint8Array) => void): this {
    this.#change("onStdout");
    this.#onStdout = listener;
    return this;
  }

  /** Call `listener` with each chunk of stderr as it arrives. The result still has all of stderr. */
  onStderr(listener: (chunk: Uint8Array) => void): this {
    this.#change("onStderr");
    this.#onStderr = listener;
    return this;
  }

  /**
   * Send a signal to the command and the child processes in its process group: 15 is TERM (the
   * default), 9 is KILL and 2 is INT. Does nothing after the command exits. Throws `not_started` if
   * the command has not started.
   */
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

  /** Start the command if it has not started, and wait for its result. `await` calls this for you. */
  then<A = ExecResult, B = never>(
    onfulfilled?: ((value: ExecResult) => A | PromiseLike<A>) | null,
    onrejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
  ): Promise<A | B> {
    return this.#start().then(onfulfilled, onrejected);
  }

  /** Return stdout as text, without the trailing newline. Runs the command if it has not started. */
  async text(): Promise<string> {
    return (await this).stdout.replace(/\r?\n$/, "");
  }

  /** Return stdout parsed as JSON. Runs the command if it has not started. */
  async json<T = any>(): Promise<T> {
    return JSON.parse((await this).stdout) as T;
  }

  /** Return stdout as bytes, exactly as the command wrote it. Runs the command if it has not started. */
  async bytes(): Promise<Uint8Array> {
    await this;
    return concat(this.#stdout);
  }

  /**
   * Read stdout line by line as each line arrives, without line endings. Starts the command if it
   * has not started.
   *
   *     for await (const line of box`tail -f /var/log/app.log`.lines()) console.log(line);
   *
   * If you leave the loop early, the command is stopped with TERM. A command that fails throws
   * `ExecError` after the last line, unless you call `nothrow()`.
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
