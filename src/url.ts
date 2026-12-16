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
