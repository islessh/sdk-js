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

/**
 * Variables and secrets that sandboxes get as environment variables.
 *
 * `isles.env` has those of the `default` environment, which sandboxes use unless you name another
 * one. `isles.environment("staging").env` has those of `staging`. `box.env` has those you set on
 * one sandbox, which replace any with the same name from its environment.
 *
 * A sandbox gets changes at its next start. Until then it keeps the old values, even if it sleeps
 * and wakes.
 */
export class Env {
  readonly #api: Control;
  readonly #scope: Scope;
  constructor(api: Control, scope: Scope) {
    this.#api = api;
    this.#scope = scope;
  }

  /**
   * List the variables and secrets. The `value` of a secret is `null`. `box.env.list()` returns
   * only what you set on that sandbox, not what it gets from its environment.
   */
  async list() {
    const scope = this.#scope;
    const result =
      "name" in scope ? await this.#api.sandboxVariables(scope) : await this.#api.environmentVariables(scope);
    return result.env;
  }

  /**
   * Replace all variables and secrets with this list. Any that are not in the list are deleted. A
   * secret without a `value` keeps its current one.
   */
  async replace(env: NamedInput[]) {
    const scope = this.#scope;
    const body = { env };
    const result =
      "name" in scope
        ? await this.#api.replaceSandboxVariables({ ...scope, body })
        : await this.#api.replaceEnvironmentVariables({ ...scope, body });
    return result.env;
  }

  /**
   * Create or change a variable, or a secret if you pass `{ secret: true }`. Code in a sandbox can
   * read a secret, but the API never returns its value.
   */
  set(variable: string, value: string, options: { secret?: boolean } = {}) {
    const body: ValueInput = { kind: options.secret ? "secret" : "variable", value };
    const target = { ...this.#scope, variable, body };
    return "name" in target ? this.#api.setSandboxVariable(target) : this.#api.setEnvironmentVariable(target);
  }

  /** Delete a variable or secret. Succeeds if it does not exist. */
  async unset(variable: string) {
    const target = { ...this.#scope, variable };
    if ("name" in target) await this.#api.deleteSandboxVariable(target);
    else await this.#api.deleteEnvironmentVariable(target);
  }
}

/**
 * A named set of variables and secrets, such as `staging`, that sandboxes share. Get one with
 * `Isles.environment()`. To create a sandbox in it, pass its name as `environment` to `isle()`.
 */
export class Environment {
  readonly name: string;
  /**
   * The environment's variables and secrets. Each change to them creates a new version of the
   * environment.
   */
  readonly env: Env;
  readonly #api: Control;
  constructor(api: Control, name: string) {
    this.#api = api;
    this.name = name;
    this.env = new Env(api, { environment: name });
  }

  /**
   * Get the environment's details, such as its description and latest version. Throws `not_found`
   * if it does not exist.
   */
  info() {
    return this.#api.getEnvironment({ environment: this.name });
  }
  /**
   * Create the environment if it does not exist, and set its description if you pass one. You can
   * safely call this again.
   *
   * With `copyFrom`, the new environment starts with everything that one has: variables, secrets,
   * connections, agents and GitHub repositories. The call then throws `name_taken` if this
   * environment already exists.
   */
  create(options: { description?: string; copyFrom?: string } = {}) {
    const { description, copyFrom } = options;
    return this.#api.setEnvironment({ environment: this.name, body: { description, copy_from: copyFrom } });
  }
  /**
   * Rename the environment. Returns an object for the new name, because this one keeps the old
   * name. Its sandboxes and snapshots stay with it, and so do the API keys limited to it.
   */
  async rename(name: string) {
    await this.#api.renameEnvironment({ environment: this.name, body: { name } });
    return new Environment(this.#api, name);
  }
  /**
   * Delete the environment with its variables, secrets and versions. Throws `in_use` if sandboxes
   * created in it still exist, and `is_default` for the `default` environment.
   */
  async remove() {
    await this.#api.deleteEnvironment({ environment: this.name });
  }
  /**
   * List the environment's versions and what changed in each, newest first. `limit` is 50 by
   * default and at most 200. Pass `before` to get only versions older than that number.
   */
  async versions(query: { before?: number; limit?: number } = {}) {
    return (await this.#api.environmentVersions({ environment: this.name, query })).versions;
  }
  /**
   * Compare two versions. Returns the names of the variables and secrets that were added, changed
   * or removed, not their values. Version 0 is the empty environment, before anything was set.
   * Throws `too_old` for versions older than the newest 500.
   */
  diff(from: number, to: number) {
    return this.#api.environmentDiff({ environment: this.name, query: { from, to } });
  }
}
