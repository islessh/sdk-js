import type { AgentSetup, ConnectionUpdate, Control, NewConnection } from "./control.ts";
export type {
  AgentInfo as Agent,
  AgentSetup as AgentChoice,
  ConnectionInfo as Connection,
  PresetInfo as ConnectionPreset,
  Traffic as ConnectionUse,
  GithubAccess as GitHubInstallation,
  SignInSession as SignIn,
  Provider as SignInKind,
  ConnectionUpdate as UpdateConnectionOptions,
} from "./control.ts";

/**
 * Settings for a new connection.
 *
 * For a common provider, set only `preset`, such as `anthropic`. For any other API, set `hosts`,
 * `header` and `format`, which is the header's value with `{secret}` in place of the key, such as
 * `Bearer {secret}`. `variables` are the environment variables sandboxes get, where `{url}` is the
 * connection's address and `{token}` the sandbox's token.
 *
 * For an MCP server, set `mcp` to its full HTTPS URL instead of `hosts` and `variables`. The key is
 * sent as a bearer token by default.
 *
 * `attach: false` creates the connection without attaching it to the `default` environment.
 */
export type CreateConnectionOptions = Partial<Omit<NewConnection, "name" | "secret">> & { attach?: boolean };

/**
 * The coding agents in every sandbox, such as Claude Code, and the connection each one uses to sign
 * in. Use it as `isles.agents`.
 *
 * These methods read and change the `default` environment. For another environment, use
 * `isles.api.environmentAgents()` and `isles.api.setEnvironmentAgent()`. Sandboxes get new settings
 * at their next start.
 */
export class Agents {
  readonly #api: Control;
  constructor(api: Control) {
    this.#api = api;
  }

  /** List the agents, with the connection and model each one uses in the `default` environment. */
  async list() {
    return (await this.#api.listAgents()).agents;
  }
  /**
   * Get an agent by name, such as `claude-code`, with the connection and model it uses in the
   * `default` environment.
   */
  get(agent: string) {
    return this.#api.getAgent({ agent });
  }
  /**
   * Turn an agent on in the `default` environment, signed in with `connection`.
   *
   *     await isles.agents.use("codex", "chatgpt");
   *
   * This also attaches the connection to that environment. Throws `not_accepted` if the agent
   * cannot use this kind of connection. For `model`, see `set()`.
   */
  use(agent: string, connection: string, options: { model?: string } = {}) {
    return this.set(agent, { connection, model: options.model });
  }
  /**
   * List the models an agent can use with `connection`, or with its current connection in the
   * `default` environment. `listed` is false if the provider did not return a list.
   */
  models(agent: string, connection?: string) {
    return this.#api.listModels({ agent, query: { connection } });
  }
  /**
   * Change an agent's connection or model in the `default` environment. What you leave out stays
   * the same.
   *
   * `connection: null` turns the agent off, and `model: null` returns to its default model. The
   * model is also cleared if the new connection is of another kind, such as a subscription instead
   * of an API key.
   */
  set(agent: string, body: AgentSetup) {
    return this.#api.configureAgent({ agent, body });
  }
  /** Turn an agent off in the `default` environment. Its connection stays attached until you detach it. */
  async clear(agent: string) {
    await this.#api.clearAgent({ agent });
  }
}

/**
 * Your organization's connections, which let sandboxes use an API key or a subscription without
 * holding the real credential. Use it as `isles.connections`.
 *
 * Isles stores the credential and adds it to the sandbox's requests. No method returns it.
 * Sandboxes get a connection at their next start after you attach it to their environment, and lose
 * it immediately when you detach it.
 */
export class Connections {
  readonly #api: Control;
  constructor(api: Control) {
    this.#api = api;
  }

  /** List your organization's connections. */
  async list() {
    return (await this.#api.listConnections()).connections;
  }
  /** Get a connection by name. Throws `not_found` if it does not exist. */
  get(connection: string) {
    return this.#api.getConnection({ connection });
  }
  /**
   * List the presets, which fill in a provider's hosts, header and variables. Those with a
   * `sign_in` do not work with `create()`: use `signIn()` instead.
   */
  async presets() {
    return (await this.#api.connectionPresets()).presets;
  }

  /**
   * Create a connection from an API key, and attach it to the `default` environment unless you pass
   * `attach: false`. `secret` is the key.
   *
   *     await isles.connections.create("anthropic", key, { preset: "anthropic" });
   *
   * If attaching fails, for example with `variable_claimed`, the connection still exists.
   */
  async create(name: string, secret: string, options: CreateConnectionOptions = {}) {
    const { attach = true, preset = "custom", ...details } = options;
    const connection = await this.#api.createConnection({ body: { ...details, name, secret, preset } });
    return attach ? this.attach(name) : connection;
  }

  /**
   * Change a connection. The change applies from the next request.
   *
   * `secret` replaces the key, and `blocked: true` refuses every request. `repositories` and
   * `permissions` apply only to a GitHub connection. Throws `signed_in` if you pass `secret` for a
   * connection made by signing in.
   */
  update(connection: string, body: ConnectionUpdate) {
    return this.#api.updateConnection({ connection, body });
  }
  /** Refuse every request that sandboxes send through the connection, until you call `unblock()`. */
  block(name: string) {
    return this.update(name, { blocked: true });
  }
  /** Allow requests through a blocked connection again. */
  unblock(name: string) {
    return this.update(name, { blocked: false });
  }
  /**
   * Delete the connection and its credential. Sandboxes lose it immediately. Succeeds if it does
   * not exist.
   */
  async remove(connection: string) {
    await this.#api.deleteConnection({ connection });
  }
  /**
   * Attach the connection to an environment. Its sandboxes can use the connection from their next
   * start. Throws `variable_claimed` if the environment already sets one of the connection's
   * environment variables.
   *
   * For an MCP server, `mcpAgents` lists the coding agents to configure: `claude-code`, `codex` or
   * `opencode`. It replaces the current selection, which starts empty. Omit it to keep the
   * selection, or pass `[]` to clear it.
   */
  attach(connection: string, environment = "default", mcpAgents?: string[]) {
    const body = mcpAgents === undefined ? undefined : { mcp_agents: mcpAgents };
    return this.#api.attachConnection({ environment, connection, body });
  }
  /**
   * Detach the connection from an environment. Its sandboxes lose the connection immediately, and
   * agents there that use it are turned off.
   */
  async detach(connection: string, environment = "default") {
    await this.#api.detachConnection({ environment, connection });
  }
  /** List the connections attached to an environment. */
  async attached(environment = "default") {
    return (await this.#api.environmentConnections({ environment })).connections;
  }

  /** List the providers that `signIn()` accepts, such as `chatgpt`. */
  async signIns() {
    return (await this.#api.listSignIns()).sign_ins;
  }
  /**
   * Start signing in to a subscription, with `chatgpt` or `claude` as the `provider`.
   *
   * For `chatgpt`, show the person the returned `url` and the `code` to enter there. For `claude`,
   * they run the returned `command`, which prints a token. Then call `finishSignIn()`. The
   * connection is named after the provider unless you pass `connection`.
   */
  signIn(provider: string, connection?: string) {
    return this.#api.startSignIn({ body: { provider, connection } });
  }
  /**
   * Finish a sign-in and return its connection. `id` is from `signIn()`.
   *
   * If the sign-in returned a `code`, call this every `interval` seconds. Until the person has
   * entered the code, it returns the sign-in with the status `pending`. If the sign-in returned a
   * `command`, pass the token that the command printed as `token`.
   */
  finishSignIn(id: string, token?: string) {
    return this.#api.finishSignIn({ id, body: { token } });
  }
  /** Cancel a sign-in that is not finished. */
  async cancelSignIn(id: string) {
    await this.#api.cancelSignIn({ id });
  }
  /**
   * Get the URL where an owner of the GitHub account or organization installs the Isles GitHub App.
   * The URL works for an hour.
   *
   * GitHub then sends them back with the values that `githubInstalled()` needs. If the connection
   * already exists, the URL signs them in to GitHub again instead.
   */
  githubInstall(connection = "github") {
    return this.#api.githubInstall({ query: { connection } });
  }
  /**
   * Create the GitHub connection from the values GitHub sends back after the person opens the
   * `githubInstall()` URL. Reauthorizing keeps the selected repositories and permissions.
   */
  githubInstalled(installationId: number, code: string, state: string) {
    return this.#api.finishGithubInstall({ body: { installation_id: installationId, code, state } });
  }
  /**
   * List every repository the Isles GitHub App is installed on. `access` is the App's access to
   * repository contents: `read`, `write` or `none`.
   */
  async repositories(connection: string) {
    return (await this.#api.listRepositories({ connection })).repositories;
  }
}
