/**
 * Both kinds reach a sandbox as environment variables. A variable's value can
 * be read back, for settings such as a URL. A secret's value cannot, for keys
 * and tokens.
 */
export type EnvKind = "secret" | "variable";

/** A variable or secret as the API lists it. */
export interface EnvEntry {
  name: string;
  kind: EnvKind;
  /** Null for a secret. The API never returns a secret's value. */
  value: string | null;
  created_at: string;
  /** When the kind or value last changed. */
  updated_at: string;
}

/** A variable or secret to set. A secret without `value` keeps its current value. */
export interface EnvInput {
  name: string;
  kind: EnvKind;
  value?: string;
}

export interface EnvironmentInfo {
  name: string;
  description: string;
  /** The latest version. Each change to the entries adds one. 0 means the environment has never had entries. */
  version: number;
  entries: number;
  /** The number of sandboxes created with this environment. For `default`, those created with only the default environment. */
  sandboxes: number;
  /** Null for a `default` environment that has never had entries. */
  created_at: string | null;
  updated_at: string | null;
}

/** One version of an environment and its changes, by name and kind. Values are never included. */
export interface EnvironmentVersion {
  version: number;
  created_at: string;
  /** The API key (`key:<id>`) or person (`user:<id>`) that made the change. Null for entries that predate versions. */
  created_by: string | null;
  changes: { name: string; kind: EnvKind; change: "added" | "changed" | "removed" }[];
}

export interface EnvironmentDiff {
  from: number;
  to: number;
  added: { name: string; kind: EnvKind }[];
  /** Entries present at both versions whose value or kind changed. */
  changed: { name: string; kind: EnvKind }[];
  removed: { name: string; kind: EnvKind }[];
}

type Request = <T>(method: string, path: string, body?: unknown) => Promise<T>;

/**
 * Variables and secrets that sandboxes receive as environment variables, at
 * three levels:
 *
 * - `client.env`: the organization's default environment, which every sandbox inherits.
 * - `client.environment(name).env`: another environment. It overrides the default for sandboxes created with it.
 * - `box.env`: a sandbox's own. It overrides both.
 *
 * A sandbox receives them when it is created and each time it starts. A
 * running sandbox picks up a change at its next `stop()` and `start()`.
 */
export class Env {
  readonly #request: Request;
  readonly #path: () => string;

  /** @internal */
  constructor(request: Request, path: () => string) {
    this.#request = request;
    this.#path = path;
  }

  /** List the entries, sorted by name. */
  async list(): Promise<EnvEntry[]> {
    return (await this.#request<{ env: EnvEntry[] }>("GET", this.#path())).env;
  }

  /** Replace all entries. Entries not listed are removed. */
  async replace(entries: EnvInput[]): Promise<EnvEntry[]> {
    return (await this.#request<{ env: EnvEntry[] }>("PUT", this.#path(), { env: entries })).env;
  }

  /** Create or update an entry. With `secret`, the value cannot be read back. */
  async set(name: string, value: string, options: { secret?: boolean } = {}): Promise<EnvEntry> {
    return this.#request<EnvEntry>("PUT", `${this.#path()}/${encodeURIComponent(name)}`, { kind: options.secret ? "secret" : "variable", value });
  }

  /** Remove an entry. Succeeds if the entry does not exist. */
  async unset(name: string): Promise<void> {
    await this.#request("DELETE", `${this.#path()}/${encodeURIComponent(name)}`);
  }
}

/**
 * An environment of the organization: a set of variables and secrets to
 * create a sandbox with (`client.sandbox(name, { environment })`). They
 * override the default environment's. Every sandbox has `default`.
 *
 * Each change to the entries creates a new version.
 * `box.info.environment_version` is the version a sandbox last received.
 */
export class Environment {
  readonly name: string;
  readonly env: Env;
  readonly #request: Request;
  readonly #path: string;

  /** @internal */
  constructor(request: Request, name: string) {
    this.name = name;
    this.#request = request;
    this.#path = `/v1/environments/${encodeURIComponent(name)}`;
    this.env = new Env(request, () => `${this.#path}/env`);
  }

  /** Return the environment's details. Fails with `not_found` if it does not exist. */
  async info(): Promise<EnvironmentInfo> {
    return this.#request<EnvironmentInfo>("GET", this.#path);
  }

  /** Create the environment, empty, if it does not exist, and set its description if given. Safe to repeat. */
  async create(options: { description?: string } = {}): Promise<EnvironmentInfo> {
    return this.#request<EnvironmentInfo>("PUT", this.#path, { description: options.description });
  }

  /** Remove the environment and its entries. Fails with `in_use` while sandboxes created with it exist. */
  async remove(): Promise<void> {
    await this.#request("DELETE", this.#path);
  }

  /** Return versions, newest first: up to `limit` (default 50), older than `before` if given. */
  async versions(options: { before?: number; limit?: number } = {}): Promise<EnvironmentVersion[]> {
    const query = new URLSearchParams();
    if (options.before !== undefined) query.set("before", String(options.before));
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    const text = query.toString();
    return (await this.#request<{ versions: EnvironmentVersion[] }>("GET", `${this.#path}/versions${text ? `?${text}` : ""}`)).versions;
  }

  /**
   * Return the changes from version `from` to version `to`, by name. With a
   * sandbox's `environment_version` and this environment's `version`, the
   * result shows what the sandbox's next start changes. Version 0 is the
   * empty environment.
   */
  async diff(from: number, to: number): Promise<EnvironmentDiff> {
    return this.#request<EnvironmentDiff>("GET", `${this.#path}/diff?from=${from}&to=${to}`);
  }
}
