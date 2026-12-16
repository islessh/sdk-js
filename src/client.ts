import { Agents, Connections, type ConnectionUse } from "./connections.ts";
import { Env, Environment, type EnvironmentInfo } from "./env.ts";
import { IslesError } from "./errors.ts";
import { hide } from "./hidden.ts";
import { Sandbox, type CreateOptions, type SandboxInfo } from "./sandbox.ts";
import { refuseRedirect, requireHttps } from "./url.ts";

export interface Options {
  /** Defaults to the `ISLES_API_KEY` environment variable. */
  apiKey?: string;
  /** Defaults to `ISLES_API_URL`, then to the public API. Must be an `https` URL, or `http` on localhost. */
  apiUrl?: string;
}

export interface Snapshot {
  id: string;
  /** The sandbox it was taken from. */
  source: string;
  created_at: string;
  /** True once the snapshot is in storage. Any node can then use it. */
  stored: boolean;
  /** Bytes the snapshot uses in storage, which count toward the organization's storage limit. Null until it is in storage. */
  stored_bytes: number | null;
  /** The size of the source sandbox. Sandboxes created from the snapshot have the same size. */
  size: number;
}

/** The organization's sandbox and snapshot counts and their limits. A request that exceeds a limit fails with `quota_exceeded`. */
export interface Usage {
  /** Absent if the API key has neither `usage:read` nor `sandboxes:read`. */
  sandboxes?: {
    count: number;
    /** The limits are absent if the API key is limited to some sandboxes or environments. */
    limit?: number;
    /** Total size in units of the sandboxes that are running or can wake on their own. */
    units: number;
    /** The most units the organization's billing tier allows at once. */
    units_limit?: number | null;
  };
  /** Absent if the API key has neither `usage:read` nor `snapshots:read`. */
  snapshots?: {
    count: number;
    limit?: number;
    /** Bytes used by snapshots in storage. */
    stored_bytes: number;
    /** New snapshots fail while `stored_bytes` is at or above this limit. */
    stored_bytes_limit?: number;
  };
}

/** The days to report. The range includes both ends. */
export interface UsageDaysOptions {
  /** The first day, as `YYYY-MM-DD`. Without it, the range is `days` days ending at `to`. */
  from?: string;
  /** The number of days ending at `to`, used when `from` is absent. Defaults to 30. */
  days?: number;
  /** The last day. Defaults to today. */
  to?: string;
  /** The IANA time zone that sets day boundaries, such as `Europe/Paris`. Defaults to UTC. */
  timeZone?: string;
  /** The number of most-used sandboxes to list separately in each day. Defaults to 10. */
  top?: number;
}

/**
 * The organization's usage for each day in a range. Running time is in
 * unit-seconds: seconds running times size, where a unit is 2 vCPUs and
 * 4 GiB. Each `cost_micros` is the usage priced at `prices`, in
 * micro-dollars. Actual charges are in the ledger.
 */
export interface UsageDays {
  from: string;
  to: string;
  time_zone: string;
  /** Each day of the range up to today, oldest first. */
  days: {
    date: string;
    /** The start of the day. */
    start: string;
    unit_seconds: number;
    cost_micros: number;
    compute_cost_micros: number;
    snapshot_cost_micros: number;
    /** Unit-seconds by sandbox `id`, for the range's most-used sandboxes. */
    sandboxes: Record<string, number>;
    /** Unit-seconds of the sandboxes not listed in `sandboxes`. */
    other_unit_seconds: number;
    /** Snapshot storage in bytes, averaged over the day so far. */
    snapshot_bytes: number;
    snapshot_byte_seconds: number;
  }[];
  /** Every sandbox that ran in the range, most used first. */
  sandboxes: {
    id: string;
    name: string;
    size: number;
    /** True if the sandbox has since been deleted. Its usage still counts. */
    removed: boolean;
    /** Seconds the sandbox was running. */
    seconds: number;
    unit_seconds: number;
    cost_micros: number;
  }[];
  compute: { seconds: number; unit_seconds: number; cost_micros: number; cost: string };
  snapshots: { byte_seconds: number; /** Average snapshot storage over the range, in bytes. */ bytes: number; cost_micros: number; cost: string };
  cost_micros: number;
  cost: string;
  prices: Prices;
}

/**
 * Prices in US dollars. A field ending in `_micros` is a whole number of
 * micro-dollars (millionths of a dollar). The field of the same name without
 * `_micros` holds the same amount in dollars, as a string with six decimal
 * places.
 */
export interface Prices {
  currency: "usd";
  /** The price of one unit (2 vCPUs and 4 GiB) running for an hour. */
  unit_hour_micros: number;
  unit_hour: string;
  /** The price of one GiB of snapshot storage for a month, beyond `snapshot_free_bytes`. */
  snapshot_gib_month_micros: number;
  snapshot_gib_month: string;
  snapshot_free_bytes: number;
  snapshot_month_seconds: number;
}

export interface BillingTier {
  name: string;
  /** Minimum payments, less refunds. */
  min_paid_micros: number;
  /** Minimum whole days since the organization's first payment. */
  min_days: number;
  max_units: number;
}

/**
 * The organization's billing state. Billing is prepaid: payments and credit
 * add to the balance, and usage subtracts from it. At a balance of zero or
 * less, creating or starting a sandbox fails with `payment_required`.
 * Exceeding `limits.units.limit` fails with `quota_exceeded`, and a reached
 * monthly spend cap fails with `spend_cap_reached`.
 */
export interface Billing {
  currency: "usd";
  balance_micros: number;
  balance: string;
  /** Payments less refunds, excluding credit. */
  paid_in_micros: number;
  first_paid_at: string | null;
  card_on_file: boolean;
  tier: { name: string; max_units: number } | null;
  limits: { units: { count: number; limit: number | null; set_by_staff: boolean } };
  burn: { units: number; compute_micros_per_hour: number; storage_micros_per_hour: number; micros_per_hour: number };
  /** Estimated time the balance reaches zero at the `burn` rate. Null when nothing is being spent. */
  runs_out_at: string | null;
  /** Usage charged this calendar month (UTC), and the spend caps. */
  spend: {
    month: string;
    spent_micros: number;
    spent: string;
    cap_micros: number | null;
    cap_reached: boolean;
    sandboxes: { name: string; cap_micros: number; spent_micros: number }[];
  };
  auto_top_up: { enabled: boolean; below_micros: number | null; amount_micros: number | null; due: boolean };
  /** When the balance reached zero or less. Null while the balance is positive. */
  depleted_at: string | null;
  recovered_at: string | null;
  /** When the organization's sandboxes stop unless funds are added. */
  stop_at: string | null;
  stopped_at: string | null;
  /** When the organization's snapshots and stopped sandboxes are deleted unless funds are added. */
  delete_at: string | null;
  deleted_at: string | null;
  /** The time up to which usage is charged. */
  metered_to: string;
  prices: Prices;
  tiers: BillingTier[];
}

export interface LedgerEntry {
  id: number;
  at: string;
  kind: "top_up" | "credit" | "usage" | "refund" | "adjustment";
  /** The change to the balance. Negative for usage and refunds. */
  amount_micros: number;
  amount: string;
  detail: Record<string, unknown>;
}

/** How far back to report. Points are 1 minute apart for `1h`, 15 minutes for `24h`, and 1 hour for `7d` and `30d`. */
export type MetricsRange = "1h" | "24h" | "7d" | "30d";
/** A metric series. `connections` covers one sandbox at a time, requires `connections:read`, and is returned only on request. */
export type MetricKind = "cpu" | "memory" | "net" | "disk" | "connections";

/** The time points shared by every series in a response: one every `step` seconds from `start`. */
export interface MetricsWindow {
  range: MetricsRange;
  step: number;
  /** The start of the first point, in Unix seconds. */
  start: number;
  end: number;
}

/**
 * A sandbox's resource use, measured by its node from outside the sandbox.
 * Each series has a value for every point in the window, or `null` where the
 * sandbox was not running. Series not requested are absent.
 */
export interface MetricSeries {
  /** False if the sandbox's node did not respond. Every value is then `null`. */
  available: boolean;
  /** Percent of the sandbox's vCPUs in use. 100 means every vCPU is busy. */
  cpu_percent?: (number | null)[];
  /** Memory in use inside the sandbox, in MiB, excluding free memory and reclaimable cache. */
  memory_used_mib?: (number | null)[];
  net_in_bytes_per_sec?: (number | null)[];
  net_out_bytes_per_sec?: (number | null)[];
  disk_read_bytes_per_sec?: (number | null)[];
  disk_write_bytes_per_sec?: (number | null)[];
  connections?: ConnectionUse[];
}

export interface MetricsOptions {
  /** Defaults to `1h`. */
  range?: MetricsRange;
  /** The series to return. Defaults to every series except `connections`. */
  metrics?: MetricKind[];
}

/** @internal */
export function metricsQuery(options: MetricsOptions & { names?: string[] }): string {
  const query = new URLSearchParams();
  if (options.range) query.set("range", options.range);
  if (options.metrics) query.set("metrics", options.metrics.join(","));
  if (options.names) query.set("names", options.names.join(","));
  const text = query.toString();
  return text ? `?${text}` : "";
}

/** A public key that can log in to the organization's sandboxes over SSH. */
export interface SshKey {
  id: string;
  name: string;
  /** `<type> <base64>`, without a comment. */
  public_key: string;
  created_at: string;
}

/**
 * A permission. In each area, `manage` includes `use` and `read`, and `use`
 * includes `read`. `members` and `billing` apply only to the dashboard: no
 * API endpoint checks them.
 */
export type Permission =
  | "sandboxes:read"
  | "sandboxes:use"
  | "sandboxes:manage"
  | "snapshots:read"
  | "snapshots:manage"
  | "environments:read"
  | "environments:use"
  | "environments:manage"
  | "connections:read"
  | "connections:use"
  | "connections:manage"
  | "keys:read"
  | "keys:manage"
  | "usage:read"
  | "audit:read"
  | "members:read"
  | "members:manage"
  | "billing:read"
  | "billing:manage";

export interface ApiKey {
  id: string;
  name: string;
  prefix: string;
  created_at: string;
  last_used_at: string | null;
  /** The permissions as granted. Permissions that `manage` and `use` include are not listed. */
  permissions: Permission[];
  /** Names of the only sandboxes the key can access. Null means any sandbox. */
  sandboxes: string[] | null;
  /** Names of the only environments the key can access. Null means any environment. */
  environments: string[] | null;
  /** When the key expires. Null means never. */
  expires_at: string | null;
}

/** Options for a new API key. A key cannot grant more than it has itself. */
export interface CreateKeyOptions {
  permissions: Permission[];
  /** Limit the key to these sandboxes, by name. The key can create sandboxes only with these names. */
  sandboxes?: string[];
  /** Limit the key to these environments, by name. The key can create sandboxes only with these environments. */
  environments?: string[];
  /** When the key expires: a `Date` or an RFC 3339 time. */
  expiresAt?: Date | string;
}

const DEFAULT_API = "https://api.isles.sh";

function env(name: string): string | undefined {
  const process = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  return process?.env?.[name] || undefined;
}

export class Isles {
  readonly #apiKey: string;
  readonly #apiUrl: string;
  /**
   * The variables and secrets of the organization's default environment.
   * Every sandbox receives them as environment variables when it is created
   * or started: `await client.env.set("API_KEY", key, { secret: true })`.
   */
  readonly env: Env;
  readonly connections: Connections;
  readonly agents: Agents;

  constructor(options: Options = {}) {
    this.#apiKey = options.apiKey ?? env("ISLES_API_KEY") ?? "";
    this.#apiUrl = requireHttps((options.apiUrl ?? env("ISLES_API_URL") ?? DEFAULT_API).replace(/\/+$/, ""), "the API URL");
    this.env = new Env((method, path, body) => this.request(method, path, body), () => "/v1/environments/default/env");
    this.connections = new Connections((method, path, body) => this.request(method, path, body));
    this.agents = new Agents((method, path, body) => this.request(method, path, body));
  }

  /** @internal */
  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    if (!this.#apiKey) throw new IslesError("unauthorized", "no API key: set ISLES_API_KEY or pass apiKey");
    let response: Response;
    try {
      response = await fetch(this.#apiUrl + path, {
        method,
        headers: { authorization: `Bearer ${this.#apiKey}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "manual",
      });
    } catch (cause) {
      throw new IslesError("unreachable", `could not reach ${this.#apiUrl}: ${(cause as Error).message}`);
    }
    refuseRedirect(response, "http_error", "the API");
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = undefined;
    }
    if (!response.ok) {
      const error = (parsed as { error?: { code?: string; message?: string } } | undefined)?.error;
      throw new IslesError(error?.code ?? "http_error", error?.message ?? (text || response.statusText), response.status);
    }
    return parsed as T;
  }

  /**
   * Return the sandbox with this name, creating it if it does not exist.
   * Repeated calls with the same name return the same sandbox. Without a
   * name, create a sandbox with a generated name.
   */
  async sandbox(name?: string, options: CreateOptions = {}): Promise<Sandbox> {
    const body = { from_snapshot: options.from, egress: options.egress, idle_timeout: options.idleTimeout, size: options.size, environment: options.environment };
    const info = name
      ? await this.request<SandboxInfo>("PUT", `/v1/sandboxes/${encodeURIComponent(name)}`, body)
      : await this.request<SandboxInfo>("POST", "/v1/sandboxes", body);
    return new Sandbox(this, info).started();
  }

  /** Return an existing sandbox. Fails with `not_found` if it does not exist. */
  async get(name: string): Promise<Sandbox> {
    return new Sandbox(this, await this.request<SandboxInfo>("GET", `/v1/sandboxes/${encodeURIComponent(name)}`));
  }

  async list(): Promise<Sandbox[]> {
    const { sandboxes } = await this.request<{ sandboxes: SandboxInfo[] }>("GET", "/v1/sandboxes");
    return sandboxes.map((info) => new Sandbox(this, info));
  }

  /**
   * Return the organization's environment with this name. This makes no API
   * request: its methods do. `create()` creates the environment.
   */
  environment(name: string): Environment {
    return new Environment((method, path, body) => this.request(method, path, body), name);
  }

  async environments(): Promise<EnvironmentInfo[]> {
    return (await this.request<{ environments: EnvironmentInfo[] }>("GET", "/v1/environments")).environments;
  }

  async snapshots(): Promise<Snapshot[]> {
    return (await this.request<{ snapshots: Snapshot[] }>("GET", "/v1/snapshots")).snapshots;
  }

  async usage(): Promise<Usage> {
    return await this.request<Usage>("GET", "/v1/usage");
  }

  /** Return the organization's sandbox and snapshot usage for each day. */
  async usageDays(options: UsageDaysOptions = {}): Promise<UsageDays> {
    const query = new URLSearchParams();
    if (options.from) query.set("from", options.from);
    if (options.to) query.set("to", options.to);
    if (options.days !== undefined) query.set("days", String(options.days));
    if (options.timeZone) query.set("tz", options.timeZone);
    if (options.top !== undefined) query.set("top", String(options.top));
    const text = query.toString();
    return await this.request<UsageDays>("GET", `/v1/usage/days${text ? `?${text}` : ""}`);
  }

  async billing(): Promise<Billing> {
    return await this.request<Billing>("GET", "/v1/billing");
  }

  /** Set the organization's monthly spend cap, auto top-up, or both, in micro-dollars. Null removes the cap or turns auto top-up off. */
  async setBilling(change: { spend_cap_micros?: number | null; auto_top_up?: { below_micros: number; amount_micros: number } | null }): Promise<Billing> {
    return await this.request<Billing>("PATCH", "/v1/billing", change);
  }

  /** Return payments, credits and charges, newest first. For the next page, pass the previous response's `next_before` as `before`. */
  async ledger(options: { limit?: number; before?: number } = {}): Promise<{ entries: LedgerEntry[]; next_before: number | null }> {
    const query = new URLSearchParams();
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.before !== undefined) query.set("before", String(options.before));
    const text = query.toString();
    return await this.request("GET", `/v1/billing/ledger${text ? `?${text}` : ""}`);
  }

  /**
   * Return the resource use of many sandboxes in one request, keyed by name:
   * every sandbox in the organization, or those in `names`. Covers at most
   * 200 sandboxes. The range cannot be `30d`.
   */
  async metrics(options: MetricsOptions & { names?: string[] } = {}): Promise<MetricsWindow & { sandboxes: Record<string, MetricSeries> }> {
    return await this.request("GET", `/v1/metrics${metricsQuery(options)}`);
  }

  async removeSnapshot(id: string): Promise<void> {
    await this.request("DELETE", `/v1/snapshots/${encodeURIComponent(id)}`);
  }

  async keys(): Promise<ApiKey[]> {
    return (await this.request<{ keys: ApiKey[] }>("GET", "/v1/keys")).keys;
  }

  /**
   * Create an API key. The response's `key` field holds the key itself, which
   * is never shown again. `console.log` of the response does not print it.
   */
  async createKey(name: string, options: CreateKeyOptions): Promise<ApiKey & { key: string }> {
    const expires_at = options.expiresAt instanceof Date ? options.expiresAt.toISOString() : options.expiresAt;
    return hide(await this.request<ApiKey & { key: string }>("POST", "/v1/keys", { name, permissions: options.permissions, sandboxes: options.sandboxes, environments: options.environments, expires_at }), "key");
  }

  /** Revoke an API key. It stops working within a few seconds. */
  async revokeKey(id: string): Promise<void> {
    await this.request("DELETE", `/v1/keys/${encodeURIComponent(id)}`);
  }

  async sshKeys(): Promise<SshKey[]> {
    return (await this.request<{ keys: SshKey[] }>("GET", "/v1/ssh-keys")).keys;
  }

  /**
   * Add a public key (the contents of a `.pub` file) that can log in to every
   * sandbox in the organization: `ssh <sandbox.ssh.user>@<sandbox.ssh.host>`.
   */
  async addSshKey(publicKey: string, name?: string): Promise<SshKey> {
    return this.request<SshKey>("POST", "/v1/ssh-keys", { public_key: publicKey, name });
  }

  /** Remove an SSH key. It stops working immediately. */
  async removeSshKey(id: string): Promise<void> {
    await this.request("DELETE", `/v1/ssh-keys/${encodeURIComponent(id)}`);
  }
}

let shared: Isles | undefined;

/**
 * Return the sandbox with this name, creating it if needed, with the API key
 * in `ISLES_API_KEY`: `await isle("fix-login")`.
 */
export async function isle(name?: string, options?: CreateOptions): Promise<Sandbox> {
  shared ??= new Isles();
  return shared.sandbox(name, options);
}
