import type { ExecResult } from "./exec.ts";
import type { Problem } from "./control.ts";

/**
 * An error from the API, a sandbox or the SDK. Check `code` in your program, because the wording of
 * `message` can change.
 */
export class IslesError extends Error {
  /** A fixed error code, such as `not_found` or `name_taken`. */
  readonly code: string;
  /** The HTTP status, or 0 if the error did not come from an HTTP response. */
  readonly status: number;
  /** ID of the API request that failed, if there is one. Include it if you contact support. */
  readonly requestId?: string;
  /** How many seconds to wait before you retry, if the API says so. */
  readonly retryAfter?: number;
  /**
   * How many units your organization can have running or asleep at the same time. Set only if the
   * request would go over this limit.
   */
  readonly unitsLimit?: number;

  constructor(code: string, message: string, status = 0, details?: Partial<Problem>) {
    super(message);
    this.name = "IslesError";
    this.code = code;
    this.status = status;
    this.requestId = details?.request_id ?? undefined;
    this.retryAfter = details?.retry_after ?? undefined;
    this.unitsLimit = details?.units_limit ?? undefined;
  }
}

/**
 * Thrown when a command exits with a code other than 0, is killed by a signal, or is stopped by its
 * `timeout` or `signal`. To get the result without an error, call `nothrow()` on the command.
 */
export class ExecError extends Error {
  /** The command that failed: the shell script, or the program and its arguments joined by spaces. */
  readonly command: string;
  /** The command's result, with everything it wrote to stdout and stderr. */
  readonly result: ExecResult;

  constructor(command: string, result: ExecResult, reason?: string) {
    const why =
      reason ?? (result.signal ? "was killed by signal " + result.signal : "exited with " + result.code);
    const message = result.stderr.trim().slice(-2000);
    super(command + " " + why + (message ? ": " + message : ""));
    this.name = "ExecError";
    this.command = command;
    this.result = result;
  }

  /** The exit code, or -1 if a signal killed the command. */
  get code() {
    return this.result.code;
  }
  /** The number of the signal that killed the command, or 0. */
  get signal() {
    return this.result.signal;
  }
  get stdout() {
    return this.result.stdout;
  }
  get stderr() {
    return this.result.stderr;
  }
}
