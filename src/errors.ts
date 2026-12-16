import type { ExecResult } from "./exec.ts";

/** An error from the API, a node or the SDK. `code` is stable, and `message` is for people. */
export class IslesError extends Error {
  /** A stable error code, such as `not_found`. */
  readonly code: string;
  /** HTTP status, or 0 if no response arrived. */
  readonly status: number;

  constructor(code: string, message: string, status = 0) {
    super(message);
    this.name = "IslesError";
    this.code = code;
    this.status = status;
  }
}

/** A command exited with a non-zero status, was killed by a signal, timed out or was aborted. */
export class ExecError extends Error {
  /** The command that ran: the script, or the arguments joined by spaces. */
  readonly command: string;
  /** Exit status, or -1 if a signal killed the process. */
  readonly code: number;
  /** The signal that killed the process, or 0. */
  readonly signal: number;
  /** The command's stdout. */
  readonly stdout: string;
  /** The command's stderr. */
  readonly stderr: string;
  /** The command's full result. */
  readonly result: ExecResult;

  constructor(command: string, result: ExecResult, reason?: string) {
    const how = reason ?? (result.signal ? `was killed by signal ${result.signal}` : `exited with ${result.code}`);
    const stderr = result.stderr.trim();
    super(`${command} ${how}${stderr ? `: ${stderr.slice(-2000)}` : ""}`);
    this.name = "ExecError";
    this.command = command;
    this.code = result.code;
    this.signal = result.signal;
    this.stdout = result.stdout;
    this.stderr = result.stderr;
    this.result = result;
  }
}
