import { mkdtemp, rm } from "node:fs/promises";
import https from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaultBrowser } from "../src/input/schema.js";
import type { NavigateResult } from "../src/mcp/navigator.js";
import { REPO } from "./mcp-helpers.js";
import { countingSite, makeAuthority, trustRoute, type Authority, type Counts, type CountingSite } from "./mcp-https-helpers.js";

/**
 * `navvi mcp` and HTTPS, from the outside: a real MCP client, the browser
 * `NAVVI_BROWSER` names, and local servers under certificates made when the
 * test starts. Two questions. Does the grant hold when what the gateway sees of
 * a request is a tunnel to a host and a port? And what does a result say of a
 * page whose certificate the machine trusts, does not trust, or that is for
 * another name?
 *
 * Every server counts TCP connections, TLS handshakes and requests. A count of
 * zero proves something only when the same server would have counted: the
 * controls at the end send the same pages through a server that was granted the
 * origins.
 */

const browser = defaultBrowser(process.env);
const trust = trustRoute(browser);

/** What each browser calls the two certificate errors. */
const UNTRUSTED = /ERR_CERT_AUTHORITY_INVALID|SEC_ERROR_UNKNOWN_ISSUER/;
const WRONG_NAME = /ERR_CERT_COMMON_NAME_INVALID|SSL_ERROR_BAD_CERT_DOMAIN/;

const NOTHING: Counts = { connections: 0, tlsStarted: 0, handshakes: 0, httpsRequests: 0, httpRequests: 0 };
const settle = (ms: number) => new Promise((done) => setTimeout(done, ms));

interface Server {
  read(url: string): Promise<NavigateResult>;
  follow(ref: string): Promise<NavigateResult>;
  close(): Promise<void>;
}

async function startNavvi(origins: string[], env: Record<string, string>): Promise<Server> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", resolve(REPO, "bin/cli.ts"), "mcp", "--provider", "local-process", "--browser", browser, ...origins.flatMap((origin) => ["--allow-origin", origin]), "--allow-private-host", "127.0.0.1"],
    cwd: REPO,
    env: { ...(process.env as Record<string, string>), NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost", ...env },
    stderr: "pipe",
  });
  // Read, so a server that says much is never held up; a failure carries its reason in the result.
  transport.stderr?.on("data", () => undefined);
  const client = new Client({ name: "navvi-test", version: "0" });
  await client.connect(transport);
  const navigate = async (args: Record<string, string>): Promise<NavigateResult> => {
    const result = await client.callTool({ name: "navigate", arguments: args }, undefined, { timeout: 90_000 });
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    return result.structuredContent as unknown as NavigateResult;
  };
  return { read: (url) => navigate({ operation: "read", url }), follow: (ref) => navigate({ operation: "follow", ref }), close: () => client.close() };
}

describe(`navvi mcp and https (${browser}, ${process.platform})`, () => {
  let dir: string;
  let trusted: Authority;
  let untrust: () => Promise<void> = async () => undefined;
  let env: Record<string, string> = {};
  /** Serves the pages that point elsewhere; granted over http and over https. */
  let home: CountingSite;
  /** Not granted at all. Its certificate is good, so nothing but the grant keeps a browser away. */
  let outsider: CountingSite;
  /** Granted over http only, and over https only. Both schemes answer on their one port. */
  let onlyHttp: CountingSite;
  let onlyHttps: CountingSite;
  /** Granted over https: a certificate of an authority nobody trusts, and a trusted one for another name. */
  let stranger: CountingSite;
  let misnamed: CountingSite;
  let navvi: Server;

  const base = () => [home.http, home.https, onlyHttp.http, onlyHttps.https, stranger.https, misnamed.https];
  const to = (from: string, path: string, origin: string) => `${from}/${path}?to=${encodeURIComponent(origin)}`;

  /** Sends one server to `target` in every way a page can, from pages of `from`. */
  async function everyWay(server: Server, from: string, target: string): Promise<Record<string, NavigateResult>> {
    const results: Record<string, NavigateResult> = {};
    results.address = await server.read(`${target}/landed`);
    const link = (await server.read(to(from, "link", target))).links?.[0];
    expect(link, "the page with the link was read").toMatchObject({ text: "Over there", url: `${target}/landed` });
    results.link = await server.follow(link!.ref);
    for (const path of ["redirect", "picture", "fetch", "socket"]) results[path] = await server.read(to(from, path, target));
    await settle(500);
    return results;
  }

  function expectRefused(results: Record<string, NavigateResult>, target: string): void {
    for (const way of ["address", "link", "redirect"]) expect(results[way], way).toMatchObject({ outcome: "denied", reason: expect.stringContaining(target) });
    for (const way of ["picture", "fetch", "socket"]) expect(results[way], way).toMatchObject({ outcome: "partial", refused: [target] });
  }

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "navvi-certs-"));
    trusted = await makeAuthority(dir, "trusted");
    const unknown = await makeAuthority(dir, "unknown");
    const good = await trusted.issue("IP:127.0.0.1,DNS:localhost");
    [home, outsider, onlyHttp, onlyHttps, misnamed, stranger] = (await Promise.all([
      ...[good, good, good, good].map(countingSite),
      countingSite(await trusted.issue("DNS:elsewhere.example")),
      countingSite(await unknown.issue("IP:127.0.0.1")),
    ])) as [CountingSite, CountingSite, CountingSite, CountingSite, CountingSite, CountingSite];
    if (trust !== undefined) ({ env, undo: untrust } = await trust(trusted));
    navvi = await startNavvi(base(), env);
  }, 120_000);

  afterAll(async () => {
    await navvi?.close();
    await untrust();
    await Promise.all([home, outsider, onlyHttp, onlyHttps, stranger, misnamed].map((site) => site?.close()));
    await rm(dir, { recursive: true, force: true });
  }, 60_000);

  // ------------------------------------------------------------ certificates

  it.skipIf(trust === undefined)("reads an https page under a certificate the machine trusts, and follows its link", async () => {
    const page = await navvi.read(`${home.https}/`);
    expect(page).toMatchObject({ outcome: "complete", source: `${home.https}/`, status: 200, title: "Lock keeper", browser });
    expect(page.text).toContain("The lock opens at nine.");
    expect(await navvi.follow(page.links![0]!.ref)).toMatchObject({ outcome: "complete", source: `${home.https}/gate`, title: "Gate" });
  });

  it.each(["address", "redirect", "refresh"])("blocks a page whose certificate the machine does not trust, and says so (%s)", async (way) => {
    const result = await navvi.read(way === "address" ? `${stranger.https}/` : to(home.http, way, stranger.https));
    expect(result.outcome, JSON.stringify(result)).toBe("blocked");
    expect(result.reason).toMatch(UNTRUSTED);
    expect(result.text).toBeUndefined();
    expect(stranger.counts.httpsRequests).toBe(0);
  });

  it.skipIf(trust === undefined)("blocks a page whose certificate is for another name, and says so", async () => {
    const result = await navvi.read(`${misnamed.https}/`);
    expect(result.outcome, JSON.stringify(result)).toBe("blocked");
    expect(result.reason).toMatch(WRONG_NAME);
    expect(result.text).toBeUndefined();
    expect(misnamed.counts.httpsRequests).toBe(0);
  });

  // --------------------------------------------------------------- the grant

  it("sends nothing to an https origin that was not granted, from an http page", async () => {
    expectRefused(await everyWay(navvi, home.http, outsider.https), outsider.https);
    expect(outsider.counts).toEqual(NOTHING);
  }, 120_000);

  it.skipIf(trust === undefined)("sends nothing to an https origin that was not granted, from an https page", async () => {
    expectRefused(await everyWay(navvi, home.https, outsider.https), outsider.https);
    expect(outsider.counts).toEqual(NOTHING);
  }, 120_000);

  it("does not open https with a grant for http of the same host and port", async () => {
    expectRefused(await everyWay(navvi, home.http, onlyHttp.https), onlyHttp.https);
    expect(onlyHttp.counts).toMatchObject({ tlsStarted: 0, handshakes: 0, httpsRequests: 0 });
  }, 120_000);

  it("does not open http with a grant for https of the same host and port", async () => {
    expectRefused(await everyWay(navvi, home.http, onlyHttps.http), onlyHttps.http);
    expect(onlyHttps.counts.httpRequests).toBe(0);
  }, 120_000);

  // ------------------------------------------------------------ the controls

  it("counts a visitor the grant does not hold, at each of those servers", async () => {
    const visit = (url: string): Promise<void> =>
      new Promise((done, failed) => void https.get(url, { ca: trusted.cert, agent: false }, (res) => res.resume().on("end", () => done())).on("error", failed));
    for (const site of [outsider, onlyHttp]) {
      const before = { ...site.counts };
      await visit(`${site.https}/landed`);
      expect(site.counts).toEqual({ ...before, connections: before.connections + 1, tlsStarted: before.tlsStarted + 1, handshakes: before.handshakes + 1, httpsRequests: before.httpsRequests + 1 });
    }
  });

  it("counts the same browser on the same pages once the origins are granted", async () => {
    const granting = await startNavvi([...base(), outsider.https, onlyHttp.https, onlyHttps.http], env);
    const added: Record<string, Record<string, Counts>> = {};
    try {
      for (const [name, site, target] of [["outsider", outsider, outsider.https], ["onlyHttp", onlyHttp, onlyHttp.https], ["onlyHttps", onlyHttps, onlyHttps.http]] as const) {
        added[name] = {};
        for (const path of ["address", "redirect", "picture", "fetch", "socket"]) {
          const before = { ...site.counts };
          await granting.read(path === "address" ? `${target}/landed` : to(home.http, path, target));
          await settle(200);
          added[name]![path] = Object.fromEntries(Object.entries(site.counts).map(([key, value]) => [key, value - before[key as keyof Counts]])) as unknown as Counts;
        }
      }
    } finally {
      await granting.close();
    }
    // In the log of every run: what the zeros above are measured against.
    console.info(`granted, ${browser} on ${process.platform}: ${JSON.stringify(added)}`);
    for (const path of ["address", "redirect", "picture", "fetch", "socket"]) {
      // Without trust a browser ends the handshake at the certificate, so a request is counted only with it.
      for (const name of ["outsider", "onlyHttp"]) {
        if (trust !== undefined) expect(added[name]![path]!.httpsRequests, `${name} ${path} ${JSON.stringify(added)}`).toBeGreaterThan(0);
      }
      expect(added.onlyHttps![path]!.httpRequests, `onlyHttps ${path} ${JSON.stringify(added)}`).toBeGreaterThan(0);
    }
    for (const name of ["outsider", "onlyHttp"]) expect(added[name]!.address!.tlsStarted).toBeGreaterThan(0);
  }, 180_000);
});
