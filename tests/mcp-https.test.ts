import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import https from "node:https";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { defaultBrowser, type BrowserName } from "../src/input/schema.js";
import { startGateway, type Gateway } from "../src/mcp/gateway.js";
import { parseGrant } from "../src/mcp/grant.js";
import type { NavigateResult } from "../src/mcp/navigator.js";
import { REPO } from "./mcp-helpers.js";
import { countingSite, makeAuthority, trustRoute, type Authority, type Certificate, type Counts, type CountingSite, type TrustRoute } from "./mcp-https-helpers.js";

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
 *
 * `NAVVI_TEST_HTTPS_BROWSERS=chromium,camoufox` runs both browsers in one go, under one authority.
 */

const browsers = (process.env.NAVVI_TEST_HTTPS_BROWSERS?.split(",") ?? [defaultBrowser(process.env)]) as BrowserName[];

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

async function startNavvi(browser: BrowserName, origins: string[], env: Record<string, string>): Promise<Server> {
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

/** What has to be put back, in the order it was changed. Undone last first, each one whatever became of the others. */
type Undo = () => Promise<unknown>;
async function undoAll(undoes: Undo[]): Promise<void> {
  const failed: unknown[] = [];
  for (const undo of undoes.splice(0).reverse()) await undo().catch((error: unknown) => failed.push(error));
  if (failed.length > 0) throw new AggregateError(failed, `not everything was put back: ${failed.map(String).join("; ")}`);
}

let trusted: Authority;
let unknown: Authority;
const machine: Undo[] = [];
/** The environment each way of trusting gave. Two browsers that share one share the change too. */
const inForce = new Map<TrustRoute, Record<string, string>>();

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "navvi-certs-"));
  machine.push(() => rm(dir, { recursive: true, force: true }));
  trusted = await makeAuthority(dir, "trusted");
  unknown = await makeAuthority(dir, "unknown");
}, 60_000);

afterAll(() => undoAll(machine), 120_000);

describe.each(browsers)(`navvi mcp and https (%s, ${process.platform})`, (browser) => {
  const trust = trustRoute(browser);
  let env: Record<string, string> = {};
  const opened: Undo[] = [];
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

  const WAYS = ["address", "link", "redirect", "picture", "fetch", "socket"] as const;
  type Way = (typeof WAYS)[number];

  /** Sends a browser to `target` in one of the ways a page can, from a page of `from`. */
  async function visit(server: Server, way: Way, from: string, target: string): Promise<NavigateResult> {
    if (way === "address") return server.read(`${target}/landed`);
    if (way !== "link") return server.read(to(from, way, target));
    const link = (await server.read(to(from, way, target))).links?.[0];
    expect(link, "the page with the link was read").toMatchObject({ text: "Over there", url: `${target}/landed` });
    return server.follow(link!.ref);
  }

  async function everyWay(server: Server, from: string, target: string): Promise<Record<string, NavigateResult>> {
    const results: Record<string, NavigateResult> = {};
    for (const way of WAYS) results[way] = await visit(server, way, from, target);
    await settle(500);
    return results;
  }

  function expectRefused(results: Record<string, NavigateResult>, target: string): void {
    for (const way of ["address", "link", "redirect"]) {
      expect(results[way], way).toMatchObject({ outcome: "denied", reason: expect.stringContaining(target) });
      expect(results[way]!.page, way).toBeUndefined();
    }
    for (const way of ["picture", "fetch", "socket"]) expect(results[way], way).toMatchObject({ outcome: "partial", refused: [target] });
  }

  beforeAll(async () => {
    const good = await trusted.issue("IP:127.0.0.1,DNS:localhost");
    const site = async (certificate: Certificate): Promise<CountingSite> => {
      const made = await countingSite(certificate);
      opened.push(made.close);
      return made;
    };
    home = await site(good);
    outsider = await site(good);
    onlyHttp = await site(good);
    onlyHttps = await site(good);
    misnamed = await site(await trusted.issue("DNS:elsewhere.example"));
    stranger = await site(await unknown.issue("IP:127.0.0.1"));
    if (trust !== undefined) {
      env = inForce.get(trust) ?? (await trust(trusted, (undo) => machine.push(undo)));
      inForce.set(trust, env);
    }
    navvi = await startNavvi(browser, base(), env);
    opened.push(navvi.close);
  }, 120_000);

  afterAll(() => undoAll(opened), 60_000);

  // ------------------------------------------------------------ certificates

  it.skipIf(trust === undefined)("reads an https page under a certificate the machine trusts, and follows its link", async () => {
    const page = await navvi.read(`${home.https}/`);
    expect(page).toMatchObject({ outcome: "complete", source: `${home.https}/`, status: 200, title: "Lock keeper", browser });
    expect(page.text).toContain("The lock opens at nine.");
    expect(page.page).toMatchObject({ headings: [{ level: 1, text: "Lock keeper" }] });
    expect(await navvi.follow(page.links![0]!.ref)).toMatchObject({ outcome: "complete", source: `${home.https}/gate`, title: "Gate", page: { headings: [{ level: 1, text: "Gate" }] } });
  });

  it.each(["address", "redirect", "refresh", "leave"])("blocks a page whose certificate the machine does not trust, and says so (%s)", async (way) => {
    const result = await navvi.read(way === "address" ? `${stranger.https}/` : to(home.http, way, stranger.https));
    expect(result.outcome, JSON.stringify(result)).toBe("blocked");
    expect(result.reason).toMatch(UNTRUSTED);
    expect(result.text).toBeUndefined();
    expect(result.page).toBeUndefined();
    expect(stranger.counts.httpsRequests).toBe(0);
  });

  it.skipIf(trust === undefined)("blocks a page whose certificate is for another name, and says so", async () => {
    const result = await navvi.read(`${misnamed.https}/`);
    expect(result.outcome, JSON.stringify(result)).toBe("blocked");
    expect(result.reason).toMatch(WRONG_NAME);
    expect(result.text).toBeUndefined();
    expect(result.page).toBeUndefined();
    expect(misnamed.counts.httpsRequests).toBe(0);
  });

  it.skipIf(browser !== "chromium" || process.platform !== "linux" || trust === undefined)("leaves the user's certificate store as it was, and starts without one it cannot use", async () => {
    const store = join(env.HOME!, ".pki", "nssdb");
    const digest = async () => Promise.all((await readdir(store)).sort().map(async (file) => `${file} ${createHash("sha256").update(await readFile(join(store, file))).digest("hex")}`));
    const before = await digest();
    expect(before.length).toBeGreaterThan(0);
    const own = await startNavvi(browser, base(), env);
    opened.push(own.close);
    expect(await own.read(`${home.https}/`)).toMatchObject({ outcome: "complete" });
    await own.close();
    expect(await digest()).toEqual(before);

    // A store that is not a database, and one whose database is a folder.
    for (const odd of ["text", "folder"]) {
      const other = await mkdtemp(join(tmpdir(), "navvi-odd-"));
      opened.push(() => rm(other, { recursive: true, force: true }));
      const database = join(other, ".pki", "nssdb", "cert9.db");
      await mkdir(odd === "folder" ? database : join(database, ".."), { recursive: true });
      if (odd === "text") await writeFile(database, "not a database");
      const without = await startNavvi(browser, base(), { ...env, HOME: other });
      opened.push(without.close);
      expect(await without.read(`${home.http}/`), odd).toMatchObject({ outcome: "complete" });
      expect(await without.read(`${home.https}/`), odd).toMatchObject({ outcome: "blocked", reason: expect.stringMatching(UNTRUSTED) });
      await without.close();
    }
  }, 120_000);

  it("calls a page partial when a granted part over https failed, which the gateway cannot see", async () => {
    // The browser does not accept the certificate, and ends the tunnel itself.
    for (const way of ["picture", "fetch"]) {
      expect(await navvi.read(to(home.http, way, stranger.https)), way).toMatchObject({ outcome: "partial", status: 200, reason: `the page asked for parts that did not come: ${stranger.https} failed` });
    }
    expect(stranger.counts.httpsRequests).toBe(0);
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
    const granting = await startNavvi(browser, [...base(), outsider.https, onlyHttp.https, onlyHttps.http], env);
    opened.push(granting.close);
    // The same pages as above: each server from an http page, and the outsider from an https page too where one can be read.
    const controls: Array<[string, CountingSite, string, string]> = [
      ["outsider", outsider, home.http, outsider.https],
      ...(trust === undefined ? [] : [["outsider from https", outsider, home.https, outsider.https] as [string, CountingSite, string, string]]),
      ["onlyHttp", onlyHttp, home.http, onlyHttp.https],
      ["onlyHttps", onlyHttps, home.http, onlyHttps.http],
    ];
    const added: Record<string, Record<string, Counts>> = {};
    for (const [name, site, from, target] of controls) {
      added[name] = {};
      for (const way of WAYS) {
        const before = { ...site.counts };
        await visit(granting, way, from, target);
        await settle(200);
        added[name]![way] = Object.fromEntries(Object.entries(site.counts).map(([key, value]) => [key, value - before[key as keyof Counts]])) as unknown as Counts;
      }
    }
    await granting.close();
    // In the log of every run: what the zeros above are measured against.
    console.info(`granted, ${browser} on ${process.platform}: ${JSON.stringify(added)}`);
    for (const [name] of controls) {
      for (const way of WAYS) {
        const count = added[name]![way]!;
        if (name === "onlyHttps") expect(count.httpRequests, `${name}, ${way}`).toBeGreaterThan(0);
        // Without trust a browser begins a handshake and ends it at the certificate. With it the request arrives, on a
        // connection that may have been open already.
        else expect(trust === undefined ? count.tlsStarted : count.httpsRequests, `${name}, ${way}`).toBeGreaterThan(0);
      }
    }
  }, 240_000);
});

// ------------------------------------------------------- a tunnel, no browser

describe("a tunnel through the gateway", () => {
  /** What the server at the far end got, whether its side of the connection is over, and what it does with a connection. */
  let far: { port: number; got: Buffer[]; over: () => boolean; onSocket: (socket: net.Socket) => void; server: net.Server };
  let gateway: Gateway;
  const undoes: Undo[] = [];

  beforeEach(async () => {
    let closed = false;
    const got: Buffer[] = [];
    const server = net.createServer((socket) => {
      socket.on("error", () => undefined);
      socket.on("close", () => (closed = true));
      far.onSocket(socket);
    });
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    far = { port: (server.address() as AddressInfo).port, got, over: () => closed, onSocket: (socket) => socket.on("data", (data: Buffer) => got.push(data)), server };
    undoes.push(() => new Promise<void>((done) => void server.close(() => done())));
    gateway = await startGateway(parseGrant([`http://127.0.0.1:${far.port}`], ["127.0.0.1"]), undefined, { firstByteMs: 1_500 });
    undoes.push(() => gateway.close());
  });
  afterEach(() => undoAll(undoes));

  /** A raw client whose tunnel is open and that has sent nothing through it. */
  async function open(): Promise<{ socket: net.Socket; over: () => boolean; answer: () => Buffer }> {
    const socket = net.connect({ port: Number(new URL(gateway.url).port), host: "127.0.0.1", allowHalfOpen: true });
    undoes.push(async () => socket.destroy());
    let over = false;
    const chunks: Buffer[] = [];
    socket.on("error", () => undefined);
    socket.on("end", () => (over = true));
    socket.on("close", () => (over = true));
    socket.on("data", (data: Buffer) => chunks.push(data));
    socket.write(`CONNECT 127.0.0.1:${far.port} HTTP/1.1\r\nHost: 127.0.0.1:${far.port}\r\n\r\n`);
    await expect.poll(() => Buffer.concat(chunks).toString(), { timeout: 2_000 }).toContain("200 Connection Established\r\n\r\n");
    chunks.length = 0;
    return { socket, over: () => over, answer: () => Buffer.concat(chunks) };
  }

  it("ends the connection to the server when the browser leaves without a byte", async () => {
    const client = await open();
    client.socket.end();
    // Well before the limit for the first byte, which would end it too.
    await expect.poll(far.over, { timeout: 1_000 }).toBe(true);
  });

  it("tells the browser when the server leaves before the first byte", async () => {
    far.onSocket = (socket) => setTimeout(() => socket.end(), 100);
    const client = await open();
    await expect.poll(client.over, { timeout: 1_000 }).toBe(true);
  });

  it("ends both sides when no byte comes within the limit", async () => {
    const client = await open();
    expect(client.over()).toBe(false);
    await expect.poll(() => client.over() && far.over(), { timeout: 4_000 }).toBe(true);
  });

  it("ends both sides at the limit also when the server keeps sending", async () => {
    far.onSocket = (socket) => {
      const talk = setInterval(() => socket.write("."), 200);
      socket.on("close", () => clearInterval(talk));
    };
    const client = await open();
    await expect.poll(() => client.over() && far.over(), { timeout: 4_000 }).toBe(true);
  });

  it("passes everything on in order once the first byte was let through, also what follows an end", async () => {
    const sent = Buffer.concat(Array.from({ length: 200 }, (_, i) => Buffer.alloc(10_000, 65 + (i % 26))));
    const reply = Buffer.concat(Array.from({ length: 200 }, (_, i) => Buffer.alloc(10_000, 97 + (i % 26))));
    far.onSocket = (socket) => {
      let length = 0;
      socket.on("data", (data: Buffer) => {
        far.got.push(data);
        length += data.length;
        // The whole answer and its end go out together, long after the limit for the first byte.
        if (length === sent.length) setTimeout(() => socket.end(reply), 2_000);
      });
    };
    const client = await open();
    client.socket.write(sent.subarray(0, 1));
    await settle(50);
    client.socket.write(sent.subarray(1));
    await expect.poll(client.over, { timeout: 10_000 }).toBe(true);
    expect(Buffer.concat(far.got).equals(sent)).toBe(true);
    expect(client.answer().equals(reply)).toBe(true);
  });

  it("sends nothing on when the first byte is of a scheme that was not granted", async () => {
    const client = await open();
    client.socket.write(Buffer.from([22, 3, 1, 0, 5, 1, 0, 0, 1, 0]));
    await expect.poll(() => client.over() && far.over(), { timeout: 1_000 }).toBe(true);
    expect(far.got).toEqual([]);
  });
});
