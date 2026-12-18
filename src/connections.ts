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

export type CreateConnectionOptions = Partial<Omit<NewConnection, "name" | "secret">> & { attach?: boolean };

export class Agents {
  readonly #api: Control;
  constructor(api: Control) {
    this.#api = api;
  }

  async list() {
    return (await this.#api.listAgents()).agents;
  }
  get(agent: string) {
    return this.#api.getAgent({ agent });
  }
  use(agent: string, connection: string, options: { model?: string } = {}) {
    return this.set(agent, { connection, model: options.model });
  }
  models(agent: string, connection?: string) {
    return this.#api.listModels({ agent, query: { connection } });
  }
  set(agent: string, body: AgentSetup) {
    return this.#api.configureAgent({ agent, body });
  }
  async clear(agent: string) {
    await this.#api.clearAgent({ agent });
  }
}

export class Connections {
  readonly #api: Control;
  constructor(api: Control) {
    this.#api = api;
  }

  async list() {
    return (await this.#api.listConnections()).connections;
  }
  get(connection: string) {
    return this.#api.getConnection({ connection });
  }
  async presets() {
    return (await this.#api.connectionPresets()).presets;
  }

  async create(name: string, secret: string, options: CreateConnectionOptions = {}) {
    const { attach = true, preset = "custom", ...details } = options;
    const connection = await this.#api.createConnection({ body: { ...details, name, secret, preset } });
    return attach ? this.attach(name) : connection;
  }

  update(connection: string, body: ConnectionUpdate) {
    return this.#api.updateConnection({ connection, body });
  }
  block(name: string) {
    return this.update(name, { blocked: true });
  }
  unblock(name: string) {
    return this.update(name, { blocked: false });
  }
  async remove(connection: string) {
    await this.#api.deleteConnection({ connection });
  }
  attach(connection: string, environment = "default") {
    return this.#api.attachConnection({ environment, connection });
  }
  async detach(connection: string, environment = "default") {
    await this.#api.detachConnection({ environment, connection });
  }
  async attached(environment = "default") {
    return (await this.#api.environmentConnections({ environment })).connections;
  }

  async signIns() {
    return (await this.#api.listSignIns()).sign_ins;
  }
  signIn(provider: string, connection?: string) {
    return this.#api.startSignIn({ body: { provider, connection } });
  }
  finishSignIn(id: string, token?: string) {
    return this.#api.finishSignIn({ id, body: { token } });
  }
  async cancelSignIn(id: string) {
    await this.#api.cancelSignIn({ id });
  }
  githubInstall(connection = "github") {
    return this.#api.githubInstall({ query: { connection } });
  }
  githubInstalled(installationId: number, code: string, state: string) {
    return this.#api.finishGithubInstall({ body: { installation_id: installationId, code, state } });
  }
  async repositories(connection: string) {
    return (await this.#api.listRepositories({ connection })).repositories;
  }
}
