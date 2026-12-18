import { Control, type BillingUpdate, type Metrics, type Samples, type Traffic } from "./control.ts";
import { Sandbox, type CreateOptions } from "./sandbox.ts";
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
export type MetricsRange = "1h" | "24h" | "7d" | "30d";
export type MetricKind = "cpu" | "memory" | "net" | "disk" | "connections";
export type MetricsWindow = Pick<Metrics, "range" | "start" | "end" | "step">;
export type MetricSeries = Samples & { connections?: Traffic[] | null };
export interface MetricsOptions {
  range?: MetricsRange;
  metrics?: MetricKind[];
}
export interface UsageDaysOptions {
  from?: string;
  to?: string;
  days?: number;
  timeZone?: string;
  top?: number;
}
type Resource = "sandboxes" | "connections" | "environments";
export type Permission =
  | `${Resource}:use`
  | `${Resource | "snapshots" | "keys" | "members" | "billing"}:${"manage" | "read"}`
  | "usage:read"
  | "audit:read";
export interface CreateKeyOptions {
  permissions: Permission[];
  sandboxes?: string[];
  environments?: string[];
  expiresAt?: Date | string;
}

export class Isles {
  readonly api: Control;
  readonly agents: Agents;
  readonly connections: Connections;
  readonly env: Env;

  constructor(options: Options = {}) {
    this.api = new Control(transport(options));
    this.connections = new Connections(this.api);
    this.agents = new Agents(this.api);
    this.env = this.environment("default").env;
  }

  async sandbox(name?: string, options: CreateOptions = {}): Promise<Sandbox> {
    const { from: from_snapshot, idleTimeout: idle_timeout, signal, ...settings } = options;
    const body = { ...settings, from_snapshot, idle_timeout };
    const info =
      name === undefined
        ? await this.api.createSandbox({ body, signal })
        : await this.api.ensureSandbox({ name, body, signal });
    return new Sandbox(this, info).started({ signal });
  }

  async get(name: string, signal?: AbortSignal) {
    return new Sandbox(this, await this.api.getSandbox({ name, signal }));
  }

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

  async list(options?: { signal?: AbortSignal }): Promise<Sandbox[]> {
    const all: Sandbox[] = [];
    for await (const sandbox of this.iterate(options)) all.push(sandbox);
    return all;
  }

  environment(name: string) {
    return new Environment(this.api, name);
  }
  async environments() {
    return (await this.api.listEnvironments()).environments;
  }
  async snapshots() {
    return (await this.api.listSnapshots()).snapshots;
  }
  removeSnapshot(id: string) {
    return this.api.deleteSnapshot({ id });
  }
  usage() {
    return this.api.usage();
  }
  usageDays({ timeZone, ...query }: UsageDaysOptions = {}) {
    return this.api.dailyUsage({ query: { ...query, tz: timeZone } });
  }
  billing() {
    return this.api.billing();
  }
  setBilling(body: BillingUpdate) {
    return this.api.updateBilling({ body });
  }
  ledger(query: { limit?: number; before?: number } = {}) {
    return this.api.ledger({ query });
  }
  metrics({ names, metrics, range }: MetricsOptions & { names?: string[] } = {}) {
    return this.api.metrics({ query: { names: names?.join(","), metrics: metrics?.join(","), range } });
  }
  async keys() {
    return (await this.api.listKeys()).keys;
  }
  async createKey(name: string, options: CreateKeyOptions) {
    const { expiresAt, ...scope } = options;
    const expires_at = expiresAt instanceof Date ? expiresAt.toISOString() : expiresAt;
    return hide(await this.api.createKey({ body: { name, expires_at, ...scope } }), "key");
  }
  async revokeKey(id: string) {
    await this.api.revokeKey({ id });
  }
  async sshKeys() {
    return (await this.api.listSshKeys()).keys;
  }
  addSshKey(publicKey: string, name?: string) {
    return this.api.registerSshKey({ body: { public_key: publicKey, name } });
  }
  async removeSshKey(id: string) {
    await this.api.removeSshKey({ id });
  }
}

export function isle(name?: string, options?: CreateOptions): Promise<Sandbox> {
  return new Isles().sandbox(name, options);
}
