import type { Control, NamedInput, ValueInput } from "./control.ts";

export type {
  Environment as EnvironmentInfo,
  Variable as EnvEntry,
  VariableKind as EnvKind,
  NamedInput as EnvInput,
  Diff as EnvironmentDiff,
  Revision as EnvironmentVersion,
} from "./control.ts";

type Scope = { name: string } | { environment: string };

export class Env {
  readonly #api: Control;
  readonly #scope: Scope;
  constructor(api: Control, scope: Scope) {
    this.#api = api;
    this.#scope = scope;
  }

  async list() {
    const scope = this.#scope;
    const result =
      "name" in scope ? await this.#api.sandboxVariables(scope) : await this.#api.environmentVariables(scope);
    return result.env;
  }

  async replace(env: NamedInput[]) {
    const scope = this.#scope;
    const body = { env };
    const result =
      "name" in scope
        ? await this.#api.replaceSandboxVariables({ ...scope, body })
        : await this.#api.replaceEnvironmentVariables({ ...scope, body });
    return result.env;
  }

  set(variable: string, value: string, options: { secret?: boolean } = {}) {
    const body: ValueInput = { kind: options.secret ? "secret" : "variable", value };
    const target = { ...this.#scope, variable, body };
    return "name" in target ? this.#api.setSandboxVariable(target) : this.#api.setEnvironmentVariable(target);
  }

  async unset(variable: string) {
    const target = { ...this.#scope, variable };
    if ("name" in target) await this.#api.deleteSandboxVariable(target);
    else await this.#api.deleteEnvironmentVariable(target);
  }
}

export class Environment {
  readonly name: string;
  readonly env: Env;
  readonly #api: Control;
  constructor(api: Control, name: string) {
    this.#api = api;
    this.name = name;
    this.env = new Env(api, { environment: name });
  }

  info() {
    return this.#api.getEnvironment({ environment: this.name });
  }
  /**
   * Creates the environment, empty, or changes the description of an existing one. With `copyFrom`, it starts with
   * everything that environment has, and fails with `name_taken` if it exists.
   */
  create(options: { description?: string; copyFrom?: string } = {}) {
    const { description, copyFrom } = options;
    return this.#api.setEnvironment({ environment: this.name, body: { description, copy_from: copyFrom } });
  }
  /** Renames it, and returns it under the new name. Its sandboxes, snapshots and API keys follow. */
  async rename(name: string) {
    await this.#api.renameEnvironment({ environment: this.name, body: { name } });
    return new Environment(this.#api, name);
  }
  async remove() {
    await this.#api.deleteEnvironment({ environment: this.name });
  }
  async versions(query: { before?: number; limit?: number } = {}) {
    return (await this.#api.environmentVersions({ environment: this.name, query })).versions;
  }
  diff(from: number, to: number) {
    return this.#api.environmentDiff({ environment: this.name, query: { from, to } });
  }
}
