import type { ExecResult } from "./exec.ts";
import type { Problem } from "./control.ts";

export class IslesError extends Error {
  readonly code: string;
  readonly status: number;
  readonly requestId?: string;
  readonly retryAfter?: number;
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

export class ExecError extends Error {
  readonly command: string;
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

  get code() {
    return this.result.code;
  }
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
