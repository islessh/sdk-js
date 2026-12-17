import { Desktop } from "./desktop.ts";
import { metricsQuery, type Isles, type MetricSeries, type MetricsOptions, type MetricsWindow, type Snapshot } from "./client.ts";
import { Env } from "./env.ts";
import { IslesError } from "./errors.ts";
import { hide } from "./hidden.ts";
import { refuseRedirect, requireHttps } from "./url.ts";
import { command, runner, type Command, type CommandOptions, type Runner } from "./command.ts";
import { Connection, type NodeAccess, type Process, type SpawnOptions } from "./exec.ts";

/** The outbound connections a sandbox can make. */
export type Egress =
  | { mode: "open" }
  | { mode: "deny" }
  | { mode: "allow"; cidrs?: string[]; domains?: string[] };

export interface CreateOptions {
  /**
   * Size in units of 2 vCPUs and 4 GiB: 1 or 2. Defaults to 1, or with
   * `from`, to the snapshot's size.
   */
  size?: 1 | 2 | 4 | 8;
  /** A snapshot ID to start from instead of the base image. */
  from?: string;
  /** The egress policy. It applies from the moment the sandbox exists. */
  egress?: Egress;
  /**
   * Seconds of inactivity before the sandbox goes to sleep. A sleeping
   * sandbox uses no memory. The next request, command or file call wakes it
   * with every process intact. Inactive means no open connections and no
   * running commands. Defaults to 0, which means never.
   */
  idleTimeout?: number;
  /**
   * The environment to create the sandbox with. At creation and at every
   * start, the sandbox receives the default environment's variables and
   * secrets, then this environment's, then its own, each overriding the
   * previous. Without it, the sandbox receives only the default environment.
   */
  environment?: string;
}

/**
 * A port open to anyone and its public address: HTTPS without the sandbox's
 * token, or raw TCP and UDP at a dedicated address.
 */
export type Port =
  | { /** The port inside the sandbox. */ port: number; kind: "https"; url: string }
  | { port: number; kind: "raw"; /** `host:public_port`. */ address: string; public_port: number };

/** A sandbox as the API returns it. */
export interface SandboxInfo {
  name: string;
  state: "creating" | "running" | "stopping" | "stopped" | "asleep" | "starting" | "moving" | "failed" | "unreachable" | "recovering" | "lost";
  /** True after 7 days or more stopped: the next `start` takes longer. */
  archived: boolean;
  /** The sandbox's hostname. HTTPS ports are at `<name>--<port>.<domain>`. */
  host: string;
  /** The token for the sandbox's private ports. Null if the API key lacks `sandboxes:use`. */
  url_token: string | null;
  ports: Port[];
  ssh: { host: string; port: number; user: string; host_keys: string[] };
  egress: Egress;
  idle_timeout: number;
  /** Units of 2 vCPUs and 4 GiB. */
  size: number;
  vcpus: number;
  memory_mib: number;
  created_at: string;
  /** The environment the sandbox was created with. `default` means only the default environment. */
  environment: string;
  /** True when the sandbox is running or asleep and its environment or the default environment changed since its last start. A restart applies the new entries. */
  environment_outdated: boolean;
  /** The sandbox's spend cap per calendar month (UTC), in micro-dollars. Null means no cap. */
  spend_cap_micros: number | null;
  /** Why billing stopped the sandbox: a depleted `balance` or a reached spend `cap`. Null otherwise. */
  /** When it is deleted if it is not started. Null unless it is stopped. */
  delete_at: string | null;
  stopped_for: "balance" | "cap" | null;
  /** The node that runs commands and file transfers. Absent if the API key lacks `sandboxes:use`. */
  node?: NodeAccess & { expires_at: number };
  /** A browser URL for the desktop. Append `#token=` and `node.token` to open it. Absent when `node` is absent. */
  desktop_url?: string;
}

/** Keeps the sandbox's tokens out of `console.log` output. */
function received(info: SandboxInfo): SandboxInfo {
  if (info.node) hide(info.node, "token");
  return hide(info, "url_token");
}

function mayNotUse(): IslesError {
  return new IslesError("forbidden", "this action requires the sandboxes:use permission", 403);
}

/** Fetch a new node token this long before the current one runs out. */
const REFRESH_MARGIN_SECS = 120;

/**
 * A sandbox. Call it to run a command, as a short form of `box.exec`:
 *
 *     const box = await isle();
 *     await box`npm test`;
 */
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export interface Sandbox {
  (strings: TemplateStringsArray, ...values: unknown[]): Command;
  (argv: string[]): Command;
}

export class Sandbox {
  readonly #client: Isles;
  readonly #connection: Connection;
  #info: SandboxInfo;
  /**
   * The sandbox's desktop: screenshots and input. The desktop starts on first
   * use or when a program opens a window. To show it in a browser, use
   * `viewDesktop`.
   */
  readonly desktop: Desktop;
  /**
   * The sandbox's own variables and secrets. They override the default
   * environment's (`client.env`) and those of the sandbox's environment.
   * Changes apply at the sandbox's next start.
   */
  readonly env: Env;

  /** @internal */
  constructor(client: Isles, info: SandboxInfo) {
    this.#client = client;
    this.#info = received(info);
    this.#connection = new Connection((refresh) => this.#access(refresh));
    this.desktop = new Desktop((method, path, body, contentType) => this.#node(method, path, body, contentType));
    this.env = new Env((method, path, body) => client.request(method, path, body), () => `${this.#path}/env`);
    // Callers hold a function that runs commands. Property reads and method
    // calls go to this object.
    const run = (first: TemplateStringsArray | string[], ...values: unknown[]) => this.exec(first as TemplateStringsArray, ...values);
    return new Proxy(run as unknown as this, {
      get: (_, property) => {
        const value = Reflect.get(this, property, this) as unknown;
        return typeof value === "function" ? value.bind(this) : value;
      },
      set: (_, property, value) => Reflect.set(this, property, value, this),
      has: (_, property) => Reflect.has(this, property),
      getPrototypeOf: () => Sandbox.prototype,
    });
  }

  get name(): string {
    return this.#info.name;
  }

  /** The state as of the last API call for this sandbox. `refresh()` updates it. */
  get state(): SandboxInfo["state"] {
    return this.#info.state;
  }

  /** The sandbox as the API last returned it. `console.log` of it does not print `url_token` or `node.token`. */
  get info(): SandboxInfo {
    return this.#info;
  }

  /** The SSH address: `ssh -p <port> <user>@<host>`, with a key added through `addSshKey`. */
  get ssh(): SandboxInfo["ssh"] {
    return this.#info.ssh;
  }

  /** The token for the sandbox's private ports. Send it as `Authorization: Bearer`. */
  get token(): string {
    if (this.#info.url_token === null) throw mayNotUse();
    return this.#info.url_token;
  }

  get #path(): string {
    return `/v1/sandboxes/${encodeURIComponent(this.#info.name)}`;
  }

  async #call(method: string, suffix = "", body?: unknown): Promise<SandboxInfo> {
    this.#info = received(await this.#client.request<SandboxInfo>(method, this.#path + suffix, body));
    return this.#info;
  }

  async #access(refresh: boolean): Promise<NodeAccess> {
    if (refresh || !this.#info.node || this.#info.node.expires_at - Date.now() / 1000 < REFRESH_MARGIN_SECS) await this.refresh();
    if (!this.#info.node) throw mayNotUse();
    requireHttps(this.#info.node.url, "the node address");
    return this.#info.node;
  }

  async refresh(): Promise<this> {
    await this.#call("GET");
    return this;
  }

  /**
   * Return the HTTPS URL of a port in the sandbox. Ports are private unless
   * exposed, and requests to a private port need the sandbox's token.
   * `withToken` adds the token to the URL for opening in a browser.
   */
  url(port: number, options: { withToken?: boolean } = {}): string {
    // It becomes part of the hostname, which the token may then be sent to.
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new IslesError("invalid", `${port} is not a valid port: use an integer from 1 to 65535`);
    const url = new URL(`https://${this.#info.host.replace(/^([^.]+)/, `$1--${port}`)}/`);
    if (options.withToken && !this.#info.ports.some((entry) => entry.port === port && entry.kind === "https")) url.searchParams.set("isles_token", this.token);
    return url.toString();
  }

  /**
   * Run a command and wait for it.
   *
   * As a template, it is a shell script, and the shell reads interpolated
   * values as text, never as syntax: ``box`git commit -m ${message}` ``. A
   * value outside quotes becomes one quoted word, and a value inside quotes
   * is escaped for them: ``box`echo "hello ${name}"` ``. Where neither is
   * safe, such as after a backslash or `$`, inside backticks, `${...}` or
   * arithmetic, or after a here-document, the call throws `IslesError` with
   * code `invalid`. A command that runs its arguments as code, such as
   * `eval` or `sh -c`, still does. With an array, the program is run
   * directly with exactly those arguments.
   *
   * Resolves to `{ stdout, stderr, code }`, and throws `ExecError` if the
   * command fails unless `.nothrow()` is added. `raw(...)` inserts trusted
   * shell text without quoting.
   */
  exec(strings: TemplateStringsArray, ...values: unknown[]): Command;
  exec(argv: string[]): Command;
  exec(first: TemplateStringsArray | string[], ...values: unknown[]): Command {
    return command(this.#connection, first, values, {});
  }

  /**
   * Returns a runner that applies these defaults to its commands. A command
   * can override them. Runners layer: `app.with({ user: "root" })` keeps
   * `app`'s options.
   *
   *     const app = box.with({ cwd: "/home/user/app", env: { NODE_ENV: "test" } });
   *     await app`npm test`;
   */
  with(options: CommandOptions): Runner {
    return runner(this.#connection, options);
  }

  /** Start a process without waiting for it. It outlives this connection. */
  spawn(argv: string[], options?: SpawnOptions): Promise<Process> {
    return this.#connection.spawn(argv, options);
  }

  /** Follow a process started earlier, by its `processId`, from any program. */
  attach(processId: number, fromSeq = 0, options?: SpawnOptions): Promise<Process> {
    return this.#connection.attach(processId, fromSeq, options);
  }

  #files(method: string, path: string, query = "", body?: BodyInit): Promise<Response> {
    return this.#node(method, `/v1/files?path=${encodeURIComponent(path)}${query}`, body);
  }

  /**
   * Send a request to the sandbox's node. The node address comes from the API
   * and is kept until its token expires, but the sandbox can move to another
   * node in the meantime. An unreachable node or a 401 (the sandbox is not on
   * that node, or the token expired) gets one retry with fresh access.
   */
  async #node(method: string, path: string, body?: BodyInit, contentType?: string): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const access = await this.#access(attempt > 0);
      let response: Response;
      try {
        response = await fetch(access.url + path, {
          method,
          headers: { authorization: `Bearer ${access.token}`, ...(contentType ? { "content-type": contentType } : {}) },
          body,
          redirect: "manual",
        });
      } catch (cause) {
        if (attempt === 0) continue;
        throw new IslesError("unreachable", `could not reach the sandbox's node: ${(cause as Error).message}`);
      }
      if (response.ok) return response;
      if (response.status === 401 && attempt === 0) continue;
      refuseRedirect(response, "node_error", "the sandbox's node");
      const code = response.status === 404 ? "not_found" : response.status === 409 ? "wrong_state" : path.startsWith("/v1/files") ? "file_error" : "node_error";
      throw new IslesError(code, (await response.text()) || response.statusText, response.status);
    }
  }

  /** Write a file, creating its directories. `mode` is like `0o644`. */
  async write(path: string, data: string | Uint8Array | Blob, options: { mode?: number } = {}): Promise<void> {
    const mode = options.mode === undefined ? "" : `&mode=${options.mode.toString(8)}`;
    await this.#files("PUT", path, mode, data as BodyInit);
  }

  async read(path: string): Promise<Uint8Array> {
    return new Uint8Array(await (await this.#files("GET", path)).arrayBuffer());
  }

  async readText(path: string): Promise<string> {
    return (await this.#files("GET", path)).text();
  }

  /**
   * Copy the running sandbox, including its memory. Each copy continues from
   * the same instant with the same files and processes. Pass names or a
   * count. The copies have this sandbox's environment.
   */
  async fork(count?: number): Promise<Sandbox[]>;
  async fork(names: string[]): Promise<Sandbox[]>;
  async fork(copies: number | string[] = 1): Promise<Sandbox[]> {
    const body = typeof copies === "number" ? { count: copies } : { names: copies };
    const { sandboxes } = await this.#client.request<{ sandboxes: SandboxInfo[] }>("POST", `${this.#path}/fork`, body);
    return sandboxes.map((info) => new Sandbox(this.#client, info));
  }

  /** Freeze the sandbox and free its memory. `start` resumes every process where it was. */
  async stop(): Promise<this> {
    this.#connection.close();
    await this.#call("POST", "/stop");
    return this;
  }

  async start(): Promise<this> {
    await this.#call("POST", "/start");
    return this.started();
  }

  /** @internal Wait for an archived sandbox that takes longer to start than one request may. */
  async started(): Promise<this> {
    if (this.state !== "starting") return this;
    while (this.state === "starting") {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      await this.refresh();
    }
    if (this.state === "stopped") throw new IslesError("unavailable", `sandbox ${this.name} did not start: try again`, 503);
    return this;
  }

  /**
   * Return the sandbox's CPU, memory, network and disk use over the last hour
   * or a longer range. The request does not wake the sandbox or keep it awake.
   */
  async metrics(options: MetricsOptions = {}): Promise<MetricsWindow & MetricSeries & { name: string }> {
    return this.#client.request("GET", `${this.#path}/metrics${metricsQuery(options)}`);
  }

  /** Take a snapshot of the sandbox. Create sandboxes from it with `{ from: id }`. */
  async snapshot(): Promise<Snapshot> {
    return this.#client.request<Snapshot>("POST", `${this.#path}/snapshots`);
  }

  async egress(policy: Egress): Promise<this> {
    await this.#call("PUT", "/egress", policy);
    return this;
  }

  /** Set the sandbox's spend cap per calendar month (UTC), in micro-dollars. Null removes the cap. */
  async setSpendCap(micros: number | null): Promise<this> {
    await this.#call("PATCH", "", { spend_cap_micros: micros });
    return this;
  }

  /** Set the idle timeout in seconds. 0 means the sandbox never sleeps. */
  async setIdleTimeout(seconds: number): Promise<this> {
    await this.#call("PATCH", "", { idle_timeout: seconds });
    return this;
  }

  /**
   * Open a port to anyone and return its public address. By default the port
   * is served over HTTPS at its URL, with no token. With `raw`, for services
   * that are not HTTP (a database, a game server, a VPN), the port gets its
   * own TCP and UDP address, which stays the same while the port is exposed.
   * The program in the sandbox does not see the sender's address. A port is
   * exposed one way at a time.
   */
  async expose(port: number, options: { raw?: boolean } = {}): Promise<Port> {
    await this.#call("PUT", `/ports/${port}`, { kind: options.raw ? "raw" : "https" });
    const entry = this.#info.ports.find((entry) => entry.port === port);
    if (!entry) throw new Error(`the API did not report port ${port} as exposed`);
    return entry;
  }

  /** Stop exposing a port, over HTTPS or raw. */
  async unexpose(port: number): Promise<void> {
    await this.#call("DELETE", `/ports/${port}`);
  }

  /** Delete the sandbox and everything in it. */
  async rm(): Promise<void> {
    this.#connection.close();
    await this.#client.request("DELETE", this.#path);
  }

  /** Close the connection to the sandbox. Nothing in the sandbox is affected. */
  close(): void {
    this.#connection.close();
  }
}
