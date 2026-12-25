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
export type Egress = { mode: "open" | "deny" } | { mode: "allow"; domains?: string[]; cidrs?: string[] };

export type SandboxSize = 1 | 2 | 4 | 8;

export interface CreateOptions {
  /** Units of 2 vCPUs and 4 GiB. The default is 1, and 2 is recommended for coding agents. */
  size?: SandboxSize;
  from?: string;
  idleTimeout?: number;
  environment?: string;
  egress?: Egress;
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
  (strings: TemplateStringsArray, ...values: unknown[]): Command;
  (argv: string[]): Command;
}

export class Sandbox {
  readonly #client: Isles;
  readonly #connection: Connection;
  readonly #handle: this;
  readonly env: Env;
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
  get state() {
    return this.#info.state;
  }
  get health() {
    return this.#info.health;
  }
  get operation() {
    return this.#info.operation;
  }
  get info() {
    return this.#info;
  }
  get ssh() {
    return this.#info.ssh;
  }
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

  exec(strings: TemplateStringsArray, ...values: unknown[]): Command;
  exec(argv: string[]): Command;
  exec(first: TemplateStringsArray | string[], ...values: unknown[]) {
    return command(this.#connection, first, values, {});
  }
  with(options: CommandOptions): Runner {
    return runner(this.#connection, options);
  }
  spawn(argv: string[], options?: SpawnOptions) {
    return this.#connection.spawn(argv, options);
  }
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
  async readText(path: string, signal?: AbortSignal) {
    return new TextDecoder().decode(await this.read(path, signal));
  }

  async fork(copies: number | string[] = 1, signal?: AbortSignal): Promise<Sandbox[]> {
    const body = typeof copies === "number" ? { count: copies } : { names: copies };
    const result = await this.#client.api.forkSandbox({ name: this.name, body, signal });
    return result.sandboxes.map((child) => new Sandbox(this.#client, child));
  }
  async sleep(signal?: AbortSignal) {
    await this.#send("POST", "/v1/sleep", undefined, undefined, signal);
    this.close();
    this.#info.state = "sleeping";
    return this.#handle;
  }
  async stop(signal?: AbortSignal) {
    await this.#update(this.#client.api.stopSandbox({ name: this.name, signal }));
    this.close();
    return this.#handle;
  }
  async start(signal?: AbortSignal) {
    await this.#update(this.#client.api.startSandbox({ name: this.name, signal }));
    return this.started({ signal });
  }

  /**
   * Change CPU and memory. Each unit adds 2 vCPUs and 4 GiB of memory.
   * A stopped sandbox stays stopped. For a running or sleeping sandbox,
   * pass `{ restart: true }` to end its processes and restart with the same disk.
   */
  async resize(
    size: SandboxSize,
    { restart = false, signal }: { restart?: boolean; signal?: AbortSignal } = {},
  ): Promise<this> {
    if (![1, 2, 4, 8].includes(size) || typeof restart !== "boolean") {
      throw new IslesError("invalid", "Expected size 1, 2, 4 or 8 and a boolean restart flag");
    }
    const previous = this.info.size;
    await this.#update(this.#client.api.updateSandbox({ name: this.name, body: { size, restart }, signal }));
    if (previous !== this.info.size) this.close();
    return this.started({ signal });
  }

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

  metrics({ range, metrics }: MetricsOptions = {}) {
    return this.#client.api.sandboxMetrics({
      name: this.name,
      query: { range, metrics: metrics?.join(",") },
    });
  }
  snapshot(signal?: AbortSignal) {
    return this.#client.api.saveSnapshot({ name: this.name, signal });
  }
  egress(body: Egress) {
    return this.#update(this.#client.api.setEgress({ name: this.name, body }));
  }
  setSpendCap(micros: number | null) {
    return this.#update(
      this.#client.api.updateSandbox({ name: this.name, body: { spend_cap_micros: micros } }),
    );
  }
  setIdleTimeout(seconds: number) {
    return this.#update(this.#client.api.updateSandbox({ name: this.name, body: { idle_timeout: seconds } }));
  }
  async expose(port: number, options: { raw?: boolean } = {}): Promise<Port> {
    const kind = options.raw ? "raw" : "https";
    await this.#update(this.#client.api.publishPort({ name: this.name, port, body: { kind } }));
    const entry = this.info.ports.find((p) => p.port === port && p.kind === kind);
    if (!entry) throw new IslesError("api_error", "expected the newly published port");
    return entry;
  }
  async unexpose(port: number) {
    await this.#update(this.#client.api.unpublishPort({ name: this.name, port }));
  }
  async rm() {
    await this.#client.api.deleteSandbox({ name: this.name });
    this.close();
  }
  close() {
    this.#connection.close();
  }
}
