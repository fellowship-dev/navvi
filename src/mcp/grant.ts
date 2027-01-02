import { isPrivateHost } from "../input/schema.js";

/**
 * The origins one `navvi mcp` server, or one `navvi gateway`, may reach. An origin is a scheme, a host
 * and a port, exactly as the browser compares them: `https://example.com` does
 * not cover `http://example.com`, `https://www.example.com` or
 * `https://example.com:8443`. There is no wildcard and no default.
 */
export interface Grant {
  /** Normalized origins, as `new URL(x).origin` prints them. */
  readonly origins: readonly string[];
  /** Hosts that may be private, loopback or local (`--allow-private-host`). */
  readonly allowPrivateHosts: readonly string[];
}

export class GrantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GrantError";
  }
}

const example = "give a scheme and a host, such as https://example.com";

/** One `--allow-origin` value as a normalized origin; throws a `GrantError` that names what is wrong with it. */
export function parseOrigin(value: string): string {
  const text = value.trim();
  if (text.includes("*")) throw new GrantError(`--allow-origin takes exact origins, not patterns: "${value}"`);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new GrantError(`--allow-origin "${value}" is not an origin; ${example}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new GrantError(`--allow-origin "${value}" must be http or https; ${example}`);
  if (url.username || url.password) throw new GrantError("--allow-origin must not carry a user name or a password");
  // Compared without the normalization `new URL` does, so `https://a.example/../x` is not read as the origin.
  const rest = text.slice(text.indexOf("://") + 3).replace(/^[^/?#]*/, "");
  if (rest !== "" && rest !== "/") throw new GrantError(`--allow-origin "${value}" has a path, a query or a fragment; an origin ends at the host or the port`);
  if (!url.hostname) throw new GrantError(`--allow-origin "${value}" has no host; ${example}`);
  return url.origin;
}

/** The grant a server starts with; throws a `GrantError` when it is empty or an entry is not an exact origin. */
export function parseGrant(origins: readonly string[], allowPrivateHosts: readonly string[] = []): Grant {
  if (origins.length === 0) throw new GrantError(`at least one --allow-origin is needed; nothing is allowed by default (${example})`);
  const parsed: string[] = [];
  for (const value of origins) {
    const origin = parseOrigin(value);
    const host = new URL(origin).hostname;
    if (isPrivateHost(host) && !allowPrivateHosts.includes(host)) {
      throw new GrantError(`--allow-origin ${origin} is a private or local address; add --allow-private-host ${host} to allow it`);
    }
    if (!parsed.includes(origin)) parsed.push(origin);
  }
  return { origins: parsed, allowPrivateHosts: [...allowPrivateHosts] };
}

/** The origin of an http(s) URL; null for any other scheme and for text that is not a URL. */
export function originOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : null;
  } catch {
    return null;
  }
}

export function isGranted(grant: Grant, url: string): boolean {
  const origin = originOf(url);
  return origin !== null && grant.origins.includes(origin);
}

/** `host:port` of an origin, with the scheme's default port written out: what a CONNECT request names. */
export function endpointOf(origin: string): string {
  const url = new URL(origin);
  return `${url.hostname}:${url.port || (url.protocol === "https:" ? "443" : "80")}`;
}
