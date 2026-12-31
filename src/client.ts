import { Control, type BillingUpdate, type Metrics, type Samples, type Traffic } from "./control.ts";
import { Sandbox, checkSize, type CreateOptions } from "./sandbox.ts";
import { Agents, Connections } from "./connections.ts";
import { Env, Environment } from "./env.ts";
import { hide } from "./hidden.ts";
import { IslesError } from "./errors.ts";
import { transport, type Options } from "./transport.ts";

export type { Options };
export type {
  Snapshot,
  Usage,
  Billing,
  Tier as BillingTier,
  LedgerEntry,
  Prices,
  DailyUsage as UsageDays,
  Key as ApiKey,
  SshKey,
} from "./control.ts";
/** How far back metrics go. `30d` works only for a single sandbox, with `Sandbox.metrics()`. */
export type MetricsRange = "1h" | "24h" | "7d" | "30d";
/**
 * What to measure. `connections` is the traffic through each of the sandbox's connections. It works
 * only with `Sandbox.metrics()`.
 */
export type MetricKind = "cpu" | "memory" | "net" | "disk" | "connections";
/**
 * The time range that metrics cover. `start` and `end` are Unix times in seconds, and `step` is the
 * number of seconds between samples.
 */
export type MetricsWindow = Pick<Metrics, "range" | "start" | "end" | "step">;
/**
 * One sandbox's metrics. Each list has one sample per `step`, oldest first. A sample is `null` if
 * nothing was measured at that time.
 */
export type MetricSeries = Samples & { connections?: Traffic[] | null };
/** Which metrics to get, and how far back. */
export interface MetricsOptions {
  /** The default is `1h`. */
  range?: MetricsRange;
  /** The default is `cpu`, `memory`, `net` and `disk`. */
  metrics?: MetricKind[];
}
/** Which days `Isles.usageDays()` returns. A range can be at most 366 days. */
export interface UsageDaysOptions {
  /** The first day, such as `2026-12-01`. If you leave it out, `days` sets how many days you get. */
  from?: string;
  /** The last day, which is included. The default is today. */
  to?: string;
  /** How many days to return, ending with `to`. The default is 30. Ignored if you set `from`. */
  days?: number;
  /** The time zone that sets when a day starts, such as `Europe/Paris`. The default is `UTC`. */
  timeZone?: string;
  /**
   * How many of the most used sandboxes to list separately in each day. The default is 10 and the
   * maximum 100. The others are added up.
   */
  top?: number;
}
type Resource = "sandboxes" | "connections" | "environments";
/**
 * What an API key can do in one area, such as `sandboxes`. In the same area, `manage` includes
 * `use` and `read`, and `use` includes `read`.
 */
export type Permission =
  | `${Resource}:use`
  | `${Resource | "snapshots" | "keys" | "members" | "billing"}:${"manage" | "read"}`
  | "usage:read"
  | "audit:read";
/** What a new API key can do. It cannot do more than the key you create it with. */
export interface CreateKeyOptions {
  permissions: Permission[];
  /** Names of the only sandboxes the key can use. If you leave it out, the key can use all of them. */
  sandboxes?: string[];
  /** Names of the only environments the key can use. If you leave it out, the key can use all of them. */
  environments?: string[];
  /**
   * When the key stops working: a `Date`, or a string such as `2027-06-30T00:00:00Z`. If you leave
   * it out, the key never expires.
   */
  expiresAt?: Date | string;
}

/**
 * A client for the Isles API. Use it to create and get sandboxes, and to manage environments,
 * connections, snapshots, API keys and billing.
 *
 *     const isles = new Isles();
 *     const box = await isles.sandbox("web");
 *
 * It reads your API key from the `ISLES_API_KEY` environment variable unless you pass `apiKey`.
 */
export class Isles {
  /**
   * Every endpoint of the HTTP API as a typed method. Use it for calls that have no method of their
   * own on `Isles`.
   */
  readonly api: Control;
  /** The connection and model that each coding agent uses in the `default` environment. */
  readonly agents: Agents;
  /** Your organization's connections, which let sandboxes use an API without holding its key. */
  readonly connections: Connections;
  /** Variables and secrets of the `default` environment, which sandboxes use unless you name another one. */
  readonly env: Env;

  /**
   * Create a client. This makes no request, so a missing or wrong API key fails at the first call,
   * with `unauthorized`.
   */
  constructor(options: Options = {}) {
    this.api = new Control(transport(options));
    this.connections = new Connections(this.api);
    this.agents = new Agents(this.api);
    this.env = this.environment("default").env;
  }

  /**
   * Get the sandbox with this name, or create it if it does not exist. Returns once the sandbox is
   * ready.
   *
   * If the sandbox is stopped, this starts it. If it is asleep, it stays asleep until you use it.
   * `options` apply only to a new sandbox: an existing one keeps its settings.
   *
   * Throws `name_taken` if another organization uses the name.
   */
  sandbox(name: string, options?: CreateOptions): Promise<Sandbox>;
  /** Create a sandbox with a generated name. Returns once the sandbox is ready. */
  sandbox(options: CreateOptions): Promise<Sandbox>;
  /** Create a sandbox with a generated name and the default options. Returns once it is ready. */
  sandbox(): Promise<Sandbox>;
  async sandbox(...args: SandboxArguments): Promise<Sandbox> {
    const { name, options } = readArguments(args);
    const { from: from_snapshot, idleTimeout: idle_timeout, signal, ...settings } = options;
    if (settings.size !== undefined) checkSize(settings.size);
    const body = { ...settings, from_snapshot, idle_timeout };
    const info =
      name === undefined
        ? await this.api.createSandbox({ body, signal })
        : await this.api.ensureSandbox({ name, body, signal });
    return new Sandbox(this, info).started({ signal });
  }

  /** Get an existing sandbox without starting or waking it. Throws `not_found` if it does not exist. */
  async get(name: string, signal?: AbortSignal) {
    return new Sandbox(this, await this.api.getSandbox({ name, signal }));
  }

  /**
   * Go through your sandboxes in name order, getting them from the API one page at a time.
   *
   *     for await (const box of isles.iterate()) console.log(box.name, box.state);
   *
   * `limit` is the number of sandboxes per page, not in total. The default is 100 and the maximum
   * 200. Pass a name as `after` to start with the sandbox that follows it.
   */
  async *iterate(options: { limit?: number; after?: string; signal?: AbortSignal } = {}) {
    let { after } = options;
    do {
      const page = await this.api.listSandboxes({
        query: { limit: options.limit, after },
        signal: options.signal,
      });
      for (const record of page.sandboxes) {
        options.signal?.throwIfAborted();
        yield new Sandbox(this, record);
      }
      if (after && page.next && page.next <= after)
        throw new IslesError("api_error", "sandbox cursor did not advance");
      after = page.next ?? undefined;
    } while (after);
  }

  /** List every sandbox your API key can access, in name order. */
  async list(options?: { signal?: AbortSignal }): Promise<Sandbox[]> {
    const all: Sandbox[] = [];
    for await (const sandbox of this.iterate(options)) all.push(sandbox);
    return all;
  }

  /**
   * Returns an object for the environment with this name. This makes no request, so the environment
   * may not exist: call `create()` on the object to create it.
   */
  environment(name: string) {
    return new Environment(this.api, name);
  }
  /** List your organization's environments. */
  async environments() {
    return (await this.api.listEnvironments()).environments;
  }
  /** List your organization's snapshots. */
  async snapshots() {
    return (await this.api.listSnapshots()).snapshots;
  }
  /**
   * Delete a snapshot. Sandboxes you created from it are not affected. Succeeds if the snapshot
   * does not exist.
   */
  removeSnapshot(id: string) {
    return this.api.deleteSnapshot({ id });
  }
  /** Get how many sandboxes, units and snapshots your organization has, and its limits. */
  usage() {
    return this.api.usage();
  }
  /** Get your organization's usage and estimated cost for each day. The default is the last 30 days. */
  usageDays({ timeZone, ...query }: UsageDaysOptions = {}) {
    return this.api.dailyUsage({ query: { ...query, tz: timeZone } });
  }
  /**
   * Get your organization's balance, hourly cost, spend cap and unit limit. Amounts in fields that
   * end in `_micros` are in micro-dollars: 1,000,000 is $1.
   */
  billing() {
    return this.api.billing();
  }
  /**
   * Change your organization's monthly spend cap, its auto top-up, or both. What you leave out
   * stays the same, and `null` turns it off. Amounts are in micro-dollars: 1,000,000 is $1.
   *
   * This adds $20 when the balance falls below $5:
   *
   *     await isles.setBilling({ auto_top_up: { below_micros: 5_000_000, amount_micros: 20_000_000 } });
   */
  setBilling(body: BillingUpdate) {
    return this.api.updateBilling({ body });
  }
  /**
   * List payments, credits and charges, newest first. `limit` is 50 by default and at most 500. For
   * the next page, pass the result's `next_before` as `before`.
   */
  ledger(query: { limit?: number; before?: number } = {}) {
    return this.api.ledger({ query });
  }
  /**
   * Get the CPU, memory, network and disk use of your sandboxes over time, listed by sandbox name.
   *
   * One call covers at most 200 sandboxes. If you have more, pass the ones you want in `names`, or
   * the call throws `invalid`. The `30d` range and the `connections` metric work only for a single
   * sandbox, with `Sandbox.metrics()`.
   */
  metrics({ names, metrics, range }: MetricsOptions & { names?: string[] } = {}) {
    return this.api.metrics({ query: { names: names?.join(","), metrics: metrics?.join(","), range } });
  }
  /**
   * List your organization's API keys. The result has the first characters of each key in `prefix`,
   * never the whole key.
   */
  async keys() {
    return (await this.api.listKeys()).keys;
  }
  /**
   * Create an API key. Save `key` from the result, because Isles never shows it again. `name` is a
   * label to recognize the key by.
   *
   *     const { key } = await isles.createKey("ci", { permissions: ["sandboxes:manage", "environments:use"] });
   *
   * Throws `forbidden` if the new key could do more, or last longer, than your own key.
   */
  async createKey(name: string, options: CreateKeyOptions) {
    const { expiresAt, ...scope } = options;
    const expires_at = expiresAt instanceof Date ? expiresAt.toISOString() : expiresAt;
    return hide(await this.api.createKey({ body: { name, expires_at, ...scope } }), "key");
  }
  /** Revoke an API key by its `id`. It stops working within a few seconds. */
  async revokeKey(id: string) {
    await this.api.revokeKey({ id });
  }
  /** List the SSH keys that can log in to your organization's sandboxes. */
  async sshKeys() {
    return (await this.api.listSshKeys()).keys;
  }
  /**
   * Add an SSH public key, which can then log in to every sandbox in your organization. `publicKey`
   * is the content of a `.pub` file. Without a `name`, the key is named after the comment at its
   * end. Throws `key_exists` if the key was already added.
   */
  addSshKey(publicKey: string, name?: string) {
    return this.api.registerSshKey({ body: { public_key: publicKey, name } });
  }
  /** Delete an SSH public key by its `id`. You can no longer log in with it. */
  async removeSshKey(id: string) {
    await this.api.removeSshKey({ id });
  }
}

/**
 * Get the sandbox with this name, or create it if it does not exist. Returns once the sandbox is
 * ready.
 *
 *     const box = await isle("web");
 *     console.log(await box`ls -la`.text());
 *
 * If the sandbox is stopped, this starts it. If it is asleep, it stays asleep until you use it.
 * `options` apply only to a new sandbox: an existing one keeps its settings.
 *
 * It reads your API key from the `ISLES_API_KEY` environment variable. To pass the key yourself,
 * use `new Isles({ apiKey }).sandbox(name)`.
 */
export function isle(name: string, options?: CreateOptions): Promise<Sandbox>;
/**
 * Create a sandbox with a generated name. Returns once the sandbox is ready.
 *
 *     const box = await isle({ idleTimeout: 900 });
 */
export function isle(options: CreateOptions): Promise<Sandbox>;
/** Create a sandbox with a generated name and the default options. Returns once it is ready. */
export function isle(): Promise<Sandbox>;
export function isle(...args: SandboxArguments): Promise<Sandbox> {
  return new Isles().sandbox(...(args as [string, CreateOptions?]));
}

type SandboxArguments = [] | [options: CreateOptions] | [name: string, options?: CreateOptions];

// A name that is undefined by mistake must not create a new sandbox on every call.
function readArguments(args: SandboxArguments): { name?: string; options: CreateOptions } {
  const [first, second] = args;
  if (typeof first === "string") return { name: first, options: second ?? {} };
  if (args.length === 0) return { options: {} };
  if (args.length === 1 && typeof first === "object" && first !== null) return { options: first };
  throw new IslesError("invalid", "sandbox name is not a string: pass a name, or leave it out to generate one");
}
