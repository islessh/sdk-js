import { IslesError } from "./errors.ts";

export function requireHttps(raw: string, source: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new IslesError("invalid", source + " is not a URL");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const safe = url.protocol === "https:" || (local && url.protocol === "http:");
  if (!safe || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new IslesError("invalid", source + " requires an HTTPS origin or localhost");
  }
  return url.origin;
}

export function refuseRedirect(response: Response, code: string, source: string): void {
  if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
    throw new IslesError(code, source + " redirected a credentialed request", response.status);
  }
}
