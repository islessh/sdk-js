/**
 * Every endpoint of the HTTP API as a typed method, with the types of its requests and responses.
 * `isles.api` is a `Control` that is ready to use.
 */
export * as api from "./control.ts";
export {
  Isles,
  isle,
  type ApiKey,
  type CreateKeyOptions,
  type Options,
  type Permission,
  type Snapshot,
  type SshKey,
  type Usage,
  type UsageDays,
  type Billing,
  type BillingTier,
  type LedgerEntry,
  type Prices,
  type UsageDaysOptions,
  type MetricKind,
  type MetricSeries,
  type MetricsOptions,
  type MetricsRange,
  type MetricsWindow,
} from "./client.ts";
export {
  Sandbox,
  type CreateOptions,
  type Egress,
  type Port,
  type SandboxInfo,
  type SandboxSize,
} from "./sandbox.ts";
export {
  Env,
  Environment,
  type EnvEntry,
  type EnvInput,
  type EnvKind,
  type EnvironmentDiff,
  type EnvironmentInfo,
  type EnvironmentVersion,
} from "./env.ts";
export {
  Agents,
  Connections,
  type Agent,
  type AgentChoice,
  type Connection,
  type ConnectionPreset,
  type ConnectionUse,
  type CreateConnectionOptions,
  type GitHubInstallation,
  type SignIn,
  type SignInKind,
  type UpdateConnectionOptions,
} from "./connections.ts";
export { Command, type CommandOptions, type Input, type Runner } from "./command.ts";
export { Process, type ExecResult, type Exit, type SpawnOptions } from "./exec.ts";
export {
  Desktop,
  viewDesktop,
  ViewError,
  type DesktopStats,
  type Button,
  type DesktopAction,
  type DesktopView,
  type ViewEnd,
  type ViewOptions,
  type ViewState,
} from "./desktop.ts";
export { ExecError, IslesError } from "./errors.ts";
export { quote, raw, type Raw } from "./shell.ts";
