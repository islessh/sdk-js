/** A credential that sandboxes use without access to the secret. */
export interface Connection {
  id: string;
  name: string;
  /** The preset the connection was created from, or `custom`. */
  preset: string;
  /** The only hosts that receive the secret, over HTTPS. */
  hosts: string[];
  /** The address where a sandbox uses the connection. `{url}` in `variables` stands for it. */
  url: string;
  header: string;
  format: string;
  /**
   * Environment variables set in each sandbox. `{url}` stands for the
   * connection's address and `{token}` for the token the sandbox presents there.
   */
  variables: Record<string, string>;
  blocked: boolean;
  status: "ok" | "blocked" | "needs_sign_in";
  /** The sign-in that created the connection. `null` for a connection created from a key. */
  sign_in: string | null;
  needs_sign_in: boolean;
  /** When the token that nodes present expires. `null` for a key. */
  expires_at: string | null;
  agents: string[];
  environments: string[];
  /** For a GitHub connection: the installation and the part of it the connection covers. */
  github: GitHubInstallation | null;
  /** The path of an MCP server on the first host, which agents receive. `null` for other connections. */
  mcp: string | null;
  created_at: string;
  updated_at: string;
}

export interface GitHubInstallation {
  installation_id: number;
  account: string;
  /** Repositories as `owner/name`. If empty, no sandbox receives the connection. */
  repositories: string[];
  /** GitHub permission names, each `read` or `write`. If empty, the connection has all of the installation's permissions. */
  permissions: Record<string, string>;
}

export interface ConnectionPreset {
  name: string;
  sign_in: string | null;
  hosts: string[];
  header: string;
  format: string;
  variables: Record<string, string>;
}

export interface CreateConnectionOptions {
  /** A preset name from `presets()`. Defaults to `custom`, which requires `hosts`, `header` and `format`. */
  preset?: string;
  hosts?: string[];
  header?: string;
  /** The header value, with `{secret}` in place of the secret: `Bearer {secret}`. */
  format?: string;
  variables?: Record<string, string>;
  /** The path of an MCP server on the first host, such as `/mcp`. */
  mcp?: string;
  /** Attach the connection to the default environment so every sandbox can use it. Defaults to true. */
  attach?: boolean;
}

export interface UpdateConnectionOptions {
  secret?: string;
  blocked?: boolean;
  /** For a GitHub connection. */
  repositories?: string[];
  permissions?: Record<string, string>;
}

/** One sandbox's traffic through one connection, with a value for each step of the window. */
export interface ConnectionUse {
  id: string;
  name: string;
  requests: number[];
  /** Requests refused for a wrong token, a host outside `hosts`, or a blocked connection. */
  refused: number[];
  bytes_sent: number[];
  bytes_received: number[];
}

export interface SignInKind {
  name: string;
  title: string;
  preset: string;
  hosts: string[];
  flow: "device" | "token";
  /** For `device`: the page where the person enters the code. */
  url?: string;
  /** For `token`: the command the person runs to create the token. */
  command?: string;
}

export interface SignIn {
  id: string;
  provider: string;
  connection: string;
  status: "pending";
  expires_at: string;
  flow?: "device" | "token";
  url?: string;
  /** For `device`: the code the person enters at `url`. */
  code?: string;
  /** For `device`: the minimum seconds between `finishSignIn` calls. */
  interval?: number;
  command?: string;
}

export interface Agent {
  name: string;
  title: string;
  command: string;
  /** The command that signs the agent in, run inside a sandbox. Set for an agent that takes no connection. */
  sign_in_command: string | null;
  connection: string | null;
  model: string | null;
  /** True if the agent works in a sandbox started now. */
  ready: boolean;
  accepts: {
    preset: string;
    sign_in: string | null;
    /** The model used when none is chosen. `null` means the agent's own default. */
    default_model: string | null;
    variables: string[];
    files: string[];
    connections: string[];
  }[];
}

/** Changes to an agent. Omitted fields stay the same, and `null` clears a field. */
export interface AgentChoice {
  connection?: string | null;
  model?: string | null;
}

type Request = <T>(method: string, path: string, body?: unknown) => Promise<T>;

/**
 * The agents that sandboxes run: `await client.agents.use("codex", "chatgpt")`.
 * Each sandbox receives the agent's connection settings at its next start.
 */
export class Agents {
  readonly #request: Request;

  /** @internal */
  constructor(request: Request) {
    this.#request = request;
  }

  async list(): Promise<Agent[]> {
    return (await this.#request<{ agents: Agent[] }>("GET", "/v1/agents")).agents;
  }

  async get(name: string): Promise<Agent> {
    return this.#request<Agent>("GET", `/v1/agents/${encodeURIComponent(name)}`);
  }

  /** Run the agent on a connection. Attaches the connection to the default environment if needed. */
  async use(name: string, connection: string, options: { model?: string } = {}): Promise<Agent> {
    return this.set(name, { connection, ...options });
  }

  /** Return the models available to the agent on `connection`, or on its current connection. */
  async models(name: string, connection?: string): Promise<{ agent: string; connection: string; models: string[]; listed: boolean }> {
    const query = connection === undefined ? "" : `?connection=${encodeURIComponent(connection)}`;
    return this.#request("GET", `/v1/agents/${encodeURIComponent(name)}/models${query}`);
  }

  async set(name: string, choice: AgentChoice): Promise<Agent> {
    return this.#request<Agent>("PUT", `/v1/agents/${encodeURIComponent(name)}`, choice);
  }

  async clear(name: string): Promise<void> {
    await this.#request("DELETE", `/v1/agents/${encodeURIComponent(name)}`);
  }
}

/**
 * The organization's connections: `await client.connections.create("claude", key, { preset: "anthropic" })`.
 * No method returns a secret. A sandbox gets a connection at its next start
 * after the connection is attached to its environment, and loses it
 * immediately on detach.
 */
export class Connections {
  readonly #request: Request;

  /** @internal */
  constructor(request: Request) {
    this.#request = request;
  }

  async list(): Promise<Connection[]> {
    return (await this.#request<{ connections: Connection[] }>("GET", "/v1/connections")).connections;
  }

  async get(name: string): Promise<Connection> {
    return this.#request<Connection>("GET", `/v1/connections/${encodeURIComponent(name)}`);
  }

  async presets(): Promise<ConnectionPreset[]> {
    return (await this.#request<{ presets: ConnectionPreset[] }>("GET", "/v1/connection-presets")).presets;
  }

  async create(name: string, secret: string, options: CreateConnectionOptions = {}): Promise<Connection> {
    const { attach = true, preset = "custom", ...parts } = options;
    const made = await this.#request<Connection>("POST", "/v1/connections", { name, preset, secret, ...parts });
    return attach ? this.attach(name) : made;
  }

  async update(name: string, changes: UpdateConnectionOptions): Promise<Connection> {
    return this.#request<Connection>("PATCH", `/v1/connections/${encodeURIComponent(name)}`, changes);
  }

  async block(name: string): Promise<Connection> {
    return this.update(name, { blocked: true });
  }

  async unblock(name: string): Promise<Connection> {
    return this.update(name, { blocked: false });
  }

  /** Remove the connection and its secret. Succeeds if the connection does not exist. */
  async remove(name: string): Promise<void> {
    await this.#request("DELETE", `/v1/connections/${encodeURIComponent(name)}`);
  }

  /** Attach the connection to an environment. The environment's sandboxes can use it from their next start. */
  async attach(name: string, environment = "default"): Promise<Connection> {
    return this.#request<Connection>("PUT", `/v1/environments/${encodeURIComponent(environment)}/connections/${encodeURIComponent(name)}`);
  }

  /** Detach the connection from an environment. The environment's sandboxes lose it immediately. */
  async detach(name: string, environment = "default"): Promise<void> {
    await this.#request("DELETE", `/v1/environments/${encodeURIComponent(environment)}/connections/${encodeURIComponent(name)}`);
  }

  async signIns(): Promise<SignInKind[]> {
    return (await this.#request<{ sign_ins: SignInKind[] }>("GET", "/v1/sign-ins")).sign_ins;
  }

  /**
   * Start a sign-in to a subscription. The person then opens `url` and enters
   * `code`, or runs `command` and returns the token.
   */
  async signIn(provider: string, connection?: string): Promise<SignIn> {
    return this.#request<SignIn>("POST", "/v1/sign-ins", { provider, connection });
  }

  /**
   * Continue a sign-in. Pass the token for a `token` sign-in, or nothing for
   * a `device` sign-in, which returns the pending `SignIn` until the person
   * enters the code. A finished sign-in returns the connection.
   */
  async finishSignIn(id: string, token?: string): Promise<Connection | SignIn> {
    return this.#request<Connection | SignIn>("POST", `/v1/sign-ins/${encodeURIComponent(id)}`, token === undefined ? {} : { token });
  }

  async cancelSignIn(id: string): Promise<void> {
    await this.#request("DELETE", `/v1/sign-ins/${encodeURIComponent(id)}`);
  }

  /** Return the URL where a person installs the GitHub App, and the `state` that GitHub returns with them. */
  async githubInstall(connection = "github"): Promise<{ url: string; state: string; expires_at: string }> {
    return this.#request("GET", `/v1/github/install?connection=${encodeURIComponent(connection)}`);
  }

  /** Create the connection from the values GitHub returns after the installation. It covers no repositories until `update` sets `repositories`. */
  async githubInstalled(installationId: number, code: string, state: string): Promise<Connection> {
    return this.#request<Connection>("POST", "/v1/github/install", { installation_id: installationId, code, state });
  }

  /** The repositories a GitHub connection's installation can reach. */
  async repositories(name: string): Promise<{ name: string; private: boolean }[]> {
    return (await this.#request<{ repositories: { name: string; private: boolean }[] }>("GET", `/v1/connections/${encodeURIComponent(name)}/repositories`)).repositories;
  }

  async attached(environment = "default"): Promise<Connection[]> {
    return (await this.#request<{ connections: Connection[] }>("GET", `/v1/environments/${encodeURIComponent(environment)}/connections`)).connections;
  }
}
