import { IslesError } from "./errors.ts";
import type { Failure, Request } from "./control.ts";
import { refuseRedirect, requireHttps } from "./url.ts";

/** Settings for an `Isles` client. */
export interface Options {
  /** Your API key. The default is the `ISLES_API_KEY` environment variable. */
  apiKey?: string;
  /**
   * Address of the API. The default is the `ISLES_API_URL` environment variable, or
   * `https://api.isles.sh`. It must use HTTPS unless it is on this computer.
   */
  apiUrl?: string;
  /**
   * Time limit for each API request, in milliseconds. The default is 120,000 (2 minutes), and 0
   * means no limit. A request that takes longer throws `IslesError` with the code `timeout`. This
   * does not limit commands.
   */
  timeoutMs?: number;
  /**
   * Your own `fetch` function for API requests, for example to use a proxy. Commands, file
   * transfers and the desktop do not use it.
   */
  fetch?: typeof fetch;
}

function setting(key: string) {
  const runtime = globalThis as { process?: { env?: Record<string, string | undefined> } };
  return runtime.process?.env?.[key] || undefined;
}

export function transport(options: Options): Request {
  const origin = requireHttps(
    options.apiUrl ?? setting("ISLES_API_URL") ?? "https://api.isles.sh",
    "API address",
  );
  const secret = options.apiKey ?? setting("ISLES_API_KEY");
  const send = options.fetch ?? globalThis.fetch.bind(globalThis);
  const deadline = options.timeoutMs ?? 120_000;
  if (!Number.isSafeInteger(deadline) || deadline < 0) throw new RangeError("Invalid timeoutMs");
  return async (method, path, body, cancellation) => {
    if (!secret) throw new IslesError("unauthorized", "set ISLES_API_KEY or pass apiKey");
    const headers = new Headers({ authorization: `Bearer ${secret}` });
    if (body !== undefined) headers.set("content-type", "application/json");
    const timer = deadline > 0 ? AbortSignal.timeout(deadline) : undefined;
    const signal = timer && cancellation ? AbortSignal.any([timer, cancellation]) : (timer ?? cancellation);
    const payload = JSON.stringify(body);
    let response: Response;
    let text: string;
    try {
      response = await send(origin + path, { method, headers, body: payload, signal, redirect: "manual" });
      refuseRedirect(response, "api_error", "the API");
      text = await response.text();
    } catch (error) {
      if (error instanceof IslesError) throw error;
      cancellation?.throwIfAborted();
      if (timer?.aborted) throw new IslesError("timeout", "request deadline exceeded");
      throw new IslesError("unreachable", "cannot reach " + origin);
    }
    if (response.status === 204) return;
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new IslesError("api_error", "expected a JSON response", response.status);
    }
    if (!response.ok) {
      const detail = (data as Partial<Failure> | null)?.error;
      const request_id = detail?.request_id ?? response.headers.get("x-request-id") ?? undefined;
      throw new IslesError(
        detail?.code ?? "api_error",
        detail?.message ?? response.statusText,
        response.status,
        { ...detail, request_id },
      );
    }
    return data;
  };
}
