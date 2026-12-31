import { type Isles, type MetricsOptions } from "./client.ts";
import { type Port, type Sandbox as SandboxInfo } from "./control.ts";
import { command, runner, type Command, type CommandOptions, type Runner } from "./command.ts";
import { Desktop } from "./desktop.ts";
import { Env } from "./env.ts";
import { IslesError } from "./errors.ts";
import { Connection, type NodeAccess, type SpawnOptions } from "./exec.ts";
import { hide } from "./hidden.ts";
import { refuseRedirect, requireHttps } from "./url.ts";

export type { SandboxInfo, Port };
/**
 * What a sandbox can connect to. `open` allows everything and `deny` blocks everything. `allow`
 * allows only the `domains` and the IP address ranges (`cidrs`) that you list.
 */
export type Egress = { mode: "open" | "deny" } | { mode: "allow"; domains?: string[]; cidrs?: string[] };

/** A sandbox's size in units. 1 unit is 1 vCPU and 2 GiB of memory. */
export type SandboxSize = 1 | 2 | 4 | 8;

export function checkSize(size: SandboxSize) {
  if (![1, 2, 4, 8].includes(size)) throw new IslesError("invalid", "Expected size 1, 2, 4 or 8");
}

/** Settings for a new sandbox. If a sandbox with the name already exists, they are ignored. */
export interface CreateOptions {
  /**
   * Size in units. 1 unit is 1 vCPU and 2 GiB of memory. The default is 2, and 4 is recommended
   * for coding agents.
   */
  size?: SandboxSize;
  /**
   * ID of a snapshot to start from, such as `snap-3f9c0a7b12de`. The sandbox always gets the
   * snapshot's size, so leave out `size`.
   */
  from?: string;
  /**
   * Seconds without use before the sandbox goes to sleep. The default is 1,800 (30 minutes) and the
   * maximum 604,800 (7 days). 0 turns off automatic sleep.
   */
  idleTimeout?: number;
  /**
   * Name of the environment whose variables, secrets and connections the sandbox gets. The default
   * is `default`.
   */
  environment?: string;
  /** What the sandbox can connect to. The default is `{ mode: "open" }`, which allows everything. */
  egress?: Egress;
  /** Stops waiting when this `AbortSignal` aborts. The sandbox may still be created. */
  signal?: AbortSignal;
}

function protect(info: SandboxInfo) {
  if (info.node) hide(info.node, "token");
  return hide(info, "url_token");
}

function forbidden() {
  return new IslesError("forbidden", "this action requires sandboxes:use", 403);
}

export interface Sandbox {
  /**
   * Make a command from a shell script in a template string, such as ``box`ls | wc -l` ``. It
   * starts when you await it or read its output.
   *
   * The SDK quotes each value you insert, so the shell reads it as text and never runs it as code.
   * It throws `invalid` in places where that is not possible, such as inside a comment.
   */
  (strings: TemplateStringsArray, ...values: unknown[]): Command;
  /** Make a command that runs one program with these arguments, without a shell: `box(["ls", "-la"])`. */
  (argv: string[]): Command;
}

/**
 * A sandbox is a Linux machine that you run commands in. Get one from `isle()` or
 * `Isles.sandbox()`.
 *
 *     const result = await box`npm test`;
 *
 * Running a command, using a file or sending a request to a port wakes a sleeping sandbox, but does
 * not start a stopped one.
 */
export class Sandbox {
  readonly #client: Isles;
  readonly #connection: Connection;
  readonly #handle: this;
  /**
   * Variables and secrets set on this sandbox only. They replace those with the same name from its
   * environment. The sandbox gets a change at its next start.
   */
  readonly env: Env;
  /** The sandbox's graphical desktop, for screenshots and for mouse and keyboard input. */
  readonly desktop: Desktop;
  #info: SandboxInfo;
  #refreshing?: Promise<this>;

  constructor(client: Isles, info: SandboxInfo) {
    this.#client = client;
    this.#info = protect(info);
    this.#connection = new Connection((force) => this.#access(force));
    this.desktop = new Desktop((...args) => this.#send(...args));
    this.env = new Env(client.api, { name: info.name });
    const run = (first: TemplateStringsArray | string[], ...values: unknown[]) =>
      command(this.#connection, first, values, {});
    this.#handle = new Proxy(run as unknown as this, {
      get: (_, key) => {
        const value: unknown = Reflect.get(this, key);
        return typeof value === "function" ? value.bind(this) : value;
      },
      has: (_, key) => key in this,
      getPrototypeOf: () => Sandbox.prototype,
    });
    return this.#handle;
  }

  get name() {
    return this.#info.name;
  }
  /** `running`, `sleeping` or `stopped`, as of the last API call for this sandbox. `refresh()` updates it. */
  get state() {
    return this.#info.state;
  }
  /**
   * `healthy` when nothing is wrong. `unreachable` means that Isles cannot contact the server the
   * sandbox runs on. `refresh()` updates it.
   */
  get health() {
    return this.#info.health;
  }
  /**
   * The change Isles is making to the sandbox, such as `restore`, or `null` if there is none.
   * `refresh()` updates it.
   */
  get operation() {
    return this.#info.operation;
  }
  /**
   * All details of the sandbox, such as its `size` and public `ports`, as of the last API call.
   * `refresh()` updates them.
   */
  get info() {
    return this.#info;
  }
  /**
   * The host, port and user for SSH: `ssh -p <port> <user>@<host>`. Add your public key with
   * `Isles.addSshKey()` first.
   */
  get ssh() {
    return this.#info.ssh;
  }
  /**
   * The token for the sandbox's private ports. Send it as `Authorization: Bearer <token>`. Throws
   * `forbidden` if your API key does not have the `sandboxes:use` permission.
   */
  get token(): string {
    if (!this.#info.url_token) throw forbidden();
    return this.#info.url_token;
  }

  async #update(response: Promise<SandboxInfo>): Promise<this> {
    const next = await response;
    if (next.id !== this.#info.id) {
      this.close();
      throw new IslesError("replaced", "the original sandbox was deleted");
    }
    if (next.revision >= this.#info.revision) this.#info = protect(next);
    return this.#handle;
  }

  /**
   * Get the sandbox's current details from the API, and return this same object. This does not
   * start or wake the sandbox. Throws `replaced` if the sandbox was deleted and a new one has its
   * name.
   */
  refresh(signal?: AbortSignal) {
    const request = () => this.#update(this.#client.api.getSandbox({ name: this.name, signal }));
    if (signal) return request();
    return (this.#refreshing ??= request().finally(() => {
      this.#refreshing = undefined;
    }));
  }

  async #access(force: boolean): Promise<NodeAccess> {
    const node = this.info.node;
    if (force || !node || node.expires_at * 1000 <= Date.now() + 30_000) await this.refresh();
    const next = this.info.node;
    if (!next) throw forbidden();
    return { token: next.token, url: requireHttps(next.url, "node address") };
  }

  /**
   * Get the HTTPS address of a port, such as `https://web--8080.isles.run/`. This makes no request.
   *
   * A port is private until you call `expose()`, and requests to it need `token`.
   * `{ withToken: true }` adds the token to the address of a private port, so that it opens in a
   * browser.
   */
  url(port: number, options: { withToken?: boolean } = {}) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new IslesError("invalid", "expected a port between 1 and 65535");
    }
    const published = this.info.ports.find((p) => p.port === port && p.kind === "https");
    const host = this.info.host.replace(/^[^.]+/, (label) => label + "--" + port);
    const url = new URL(`https://${host}/`);
    if (options.withToken && !published) url.searchParams.set("isles_token", this.token);
    return url.href;
  }

  /**
   * Make a command from a shell script in a template string. ``box.exec`ls` `` is the same as
   * ``box`ls` ``.
   */
  exec(strings: TemplateStringsArray, ...values: unknown[]): Command;
  /**
   * Make a command that runs one program with these arguments, without a shell. `box.exec(["ls"])`
   * is the same as `box(["ls"])`.
   */
  exec(argv: string[]): Command;
  exec(first: TemplateStringsArray | string[], ...values: unknown[]) {
    return command(this.#connection, first, values, {});
  }
  /**
   * Returns an object that runs commands in this sandbox with the working directory, environment
   * variables, user and time limit you give it. The guides call this object a runner.
   *
   *     const app = box.with({ cwd: "/home/user/app", env: { NODE_ENV: "test" } });
   *     await app`npm test`;
   *
   * Commands you run on the sandbox itself, and processes you start with `spawn()`, do not use
   * these settings.
   */
  with(options: CommandOptions): Runner {
    return runner(this.#connection, options);
  }
  /**
   * Start a program in the background. Returns once it has started, without waiting for it to exit.
   * `argv` is the program and its arguments, run without a shell.
   *
   *     const dev = await box.spawn(["npm", "run", "dev"], { cwd: "/home/user/app" });
   *
   * The process keeps running after your program exits, and the sandbox does not go to sleep until
   * it ends.
   */
  spawn(argv: string[], options?: SpawnOptions) {
    return this.#connection.spawn(argv, options);
  }
  /**
   * Follow a process that is already in the sandbox, by its `Process.processId`.
   *
   * `fromSeq` is the number of the first chunk of output you want. The default, 0, gives all the
   * output the sandbox still has, then new output as it arrives. To continue after a chunk you
   * already have, pass its number plus 1. Of the `options`, only `onStdout`, `onStderr` and
   * `onStdinRefused` are used.
   */
  attach(process: number, fromSeq = 0, options?: SpawnOptions) {
    return this.#connection.attach(process, fromSeq, options);
  }

  async #send(
    method: string,
    path: string,
    body?: BodyInit,
    contentType?: string,
    signal?: AbortSignal,
  ): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      const { url, token } = await this.#access(attempt === 1);
      const headers = new Headers({ authorization: "Bearer " + token });
      if (contentType) headers.set("content-type", contentType);
      let response;
      try {
        response = await fetch(url + path, { method, headers, body, signal, redirect: "manual" });
      } catch {
        signal?.throwIfAborted();
        if (!attempt && method === "GET") continue;
        throw new IslesError("unreachable", "lost the connection to the sandbox");
      }
      if (response.ok) return response;
      if (response.status === 401 && !attempt) {
        await response.body?.cancel();
        continue;
      }
      refuseRedirect(response, "node_error", "the sandbox");
      const code =
        response.status === 404
          ? "not_found"
          : response.status === 409
            ? "wrong_state"
            : path.startsWith("/v1/files")
              ? "file_error"
              : "node_error";
      throw new IslesError(code, (await response.text()) || response.statusText, response.status);
    }
  }

  /**
   * Write a file, replacing it if it exists. Creates missing folders. A relative `path` starts in
   * the home directory of the sandbox's default user.
   *
   * `mode` sets the file's permissions, such as `0o755`. Without it, an existing file keeps its
   * permissions and a new one gets `0o644`.
   */
  async write(
    path: string,
    data: string | Uint8Array | Blob,
    options: { mode?: number; signal?: AbortSignal } = {},
  ) {
    const args = new URLSearchParams({ path });
    if (options.mode !== undefined) args.set("mode", options.mode.toString(8));
    const response = await this.#send(
      "PUT",
      "/v1/files?" + args,
      data as BodyInit,
      undefined,
      options.signal,
    );
    await response.body?.cancel();
  }
  /**
   * Read a file as bytes. A relative `path` starts in the home directory of the sandbox's default
   * user. Throws `not_found` if the file does not exist.
   */
  async read(path: string, signal?: AbortSignal) {
    const response = await this.#send(
      "GET",
      "/v1/files?" + new URLSearchParams({ path }),
      undefined,
      undefined,
      signal,
    );
    return new Uint8Array(await response.arrayBuffer());
  }
  /** Read a file as UTF-8 text. Throws `not_found` if the file does not exist. */
  async readText(path: string, signal?: AbortSignal) {
    return new TextDecoder().decode(await this.read(path, signal));
  }

  /**
   * Copy the sandbox, with its files, memory and running processes. Pass a list of names, or a
   * number to get that many copies with generated names. The maximum is 64 copies.
   *
   * The copies continue from the same point, and this sandbox keeps running. A sleeping sandbox
   * wakes first. A stopped one throws `wrong_state`. Each copy has the same size, environment,
   * variables, egress and public HTTPS ports.
   */
  async fork(copies: number | string[] = 1, signal?: AbortSignal): Promise<Sandbox[]> {
    const body = typeof copies === "number" ? { count: copies } : { names: copies };
    const result = await this.#client.api.forkSandbox({ name: this.name, body, signal });
    return result.sandboxes.map((child) => new Sandbox(this.#client, child));
  }
  /**
   * Put the sandbox to sleep now. The next command, file call or request to a port wakes it, and
   * its processes continue.
   */
  async sleep(signal?: AbortSignal) {
    await this.#send("POST", "/v1/sleep", undefined, undefined, signal);
    this.close();
    this.#info.state = "sleeping";
    return this.#handle;
  }
  /**
   * Shut down the sandbox. This ends all processes and discards memory, but keeps files. The
   * sandbox stays off until you start it.
   */
  async stop(signal?: AbortSignal) {
    await this.#update(this.#client.api.stopSandbox({ name: this.name, signal }));
    this.close();
    return this.#handle;
  }
  /**
   * Start a stopped sandbox, or wake a sleeping one. Returns once it is running. A stopped sandbox
   * boots from its disk with the current variables and secrets.
   */
  async start(signal?: AbortSignal) {
    await this.#update(this.#client.api.startSandbox({ name: this.name, signal }));
    return this.started({ signal });
  }

  /**
   * Change the sandbox's CPU and memory. `size` is in units: 1 unit is 1 vCPU and 2 GiB of memory.
   *
   * A stopped sandbox stays stopped. A running or sleeping one throws `wrong_state` unless you pass
   * `{ restart: true }`, which ends its processes and restarts it with the same files.
   */
  async resize(
    size: SandboxSize,
    { restart = false, signal }: { restart?: boolean; signal?: AbortSignal } = {},
  ): Promise<this> {
    checkSize(size);
    if (typeof restart !== "boolean") throw new IslesError("invalid", "Expected a boolean restart flag");
    const previous = this.info.size;
    await this.#update(this.#client.api.updateSandbox({ name: this.name, body: { size, restart }, signal }));
    if (previous !== this.info.size) this.close();
    return this.started({ signal });
  }

  /**
   * Wait until Isles has finished creating, starting or restoring the sandbox. `isle()` and
   * `start()` already do this for you.
   *
   * Throws a `TimeoutError` after `timeoutMs`, which is 90,000 by default, and `unavailable` if the
   * sandbox did not start.
   */
  async started(options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<this> {
    if (!this.#starting()) return this.#handle;
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 90_000);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    let interval = 100;
    do {
      signal.throwIfAborted();
      await new Promise((resolve) => setTimeout(resolve, interval));
      await this.refresh(signal);
      interval = Math.min(1000, interval * 2);
    } while (this.#starting());
    if (this.state !== "running" || this.health !== "healthy") {
      throw new IslesError("unavailable", "sandbox failed to start", 503);
    }
    return this.#handle;
  }
  #starting() {
    return this.operation === "create" || this.operation === "start" || this.operation === "restore";
  }

  /**
   * Get the sandbox's CPU, memory, network and disk use over time. This does not wake the sandbox
   * or keep it awake.
   */
  metrics({ range, metrics }: MetricsOptions = {}) {
    return this.#client.api.sandboxMetrics({
      name: this.name,
      query: { range, metrics: metrics?.join(",") },
    });
  }
  /**
   * Save a copy of the sandbox. Create new sandboxes from it with
   * `isle("copy", { from: snapshot.id })`. The snapshot of a running sandbox includes its memory.
   * The snapshot of a stopped one has only its files.
   */
  snapshot(signal?: AbortSignal) {
    return this.#client.api.saveSnapshot({ name: this.name, signal });
  }
  /**
   * Set what the sandbox can connect to. This takes effect immediately, including for connections
   * that are already open.
   */
  egress(body: Egress) {
    return this.#update(this.#client.api.setEgress({ name: this.name, body }));
  }
  /**
   * Set the most the sandbox can cost in a calendar month (UTC), in micro-dollars: 1,000,000 is $1.
   * Isles stops the sandbox when it reaches the cap. `null` removes the cap.
   */
  setSpendCap(micros: number | null) {
    return this.#update(
      this.#client.api.updateSandbox({ name: this.name, body: { spend_cap_micros: micros } }),
    );
  }
  /**
   * Set how many seconds the sandbox stays running without use before it goes to sleep. The maximum
   * is 604,800 (7 days). 0 turns off automatic sleep.
   */
  setIdleTimeout(seconds: number) {
    return this.#update(this.#client.api.updateSandbox({ name: this.name, body: { idle_timeout: seconds } }));
  }
  /**
   * Make a port public, so that anyone can open it without a token. Returns the port with its
   * public address.
   *
   * The port is served over HTTPS at its usual address. For traffic that is not HTTP, such as a
   * database, pass `{ raw: true }`: the port gets its own address for TCP and UDP, which stays the
   * same while the port is public.
   */
  async expose(port: number, options: { raw?: boolean } = {}): Promise<Port> {
    const kind = options.raw ? "raw" : "https";
    await this.#update(this.#client.api.publishPort({ name: this.name, port, body: { kind } }));
    const entry = this.info.ports.find((p) => p.port === port && p.kind === kind);
    if (!entry) throw new IslesError("api_error", "expected the newly published port");
    return entry;
  }
  /** Make a public port private again. This works for HTTPS and raw ports. */
  async unexpose(port: number) {
    await this.#update(this.#client.api.unpublishPort({ name: this.name, port }));
  }
  /**
   * Delete the sandbox and its files. Snapshots you took of it are kept. Succeeds if the sandbox
   * does not exist.
   */
  async rm() {
    await this.#client.api.deleteSandbox({ name: this.name });
    this.close();
  }
  /**
   * Close your program's connection to the sandbox. The sandbox and its processes keep running, but
   * a command you are waiting for throws `IslesError` with the code `closed`.
   *
   * You rarely need this, because the connection closes by itself when nothing uses it. The next
   * command opens a new one.
   */
  close() {
    this.#connection.close();
  }
}
