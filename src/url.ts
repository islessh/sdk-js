import { IslesError } from "./errors.ts";

/** Returns the URL if credentials sent to it are encrypted. Plain HTTP passes only for this computer. */
export function requireHttps(url: string, what: string): string {
  let parts: URL;
  try {
    parts = new URL(url);
  } catch {
    throw new IslesError("invalid", `${what} is not a URL`);
  }
  if (parts.protocol === "https:" || (parts.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parts.hostname))) return url;
  throw new IslesError("invalid", `${what} must be an https URL, not ${parts.protocol}//${parts.hostname}`);
}

/** Requests carry credentials, so they are sent with `redirect: "manual"` and a redirect is an error. */
export function refuseRedirect(response: Response, code: string, from: string): void {
  if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
    throw new IslesError(code, `${from} answered with a redirect, which the SDK does not follow`, response.status);
  }
}
