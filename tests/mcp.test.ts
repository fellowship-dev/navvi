import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import http from "node:http";
import net from "node:net";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { launch, type LaunchedBrowser } from "../src/browser/launch.js";
import { defaultBrowser } from "../src/input/schema.js";
import { DriverError, type PageCapture, type PageDriver } from "../src/mcp/driver.js";
import { robotsHeaderIn } from "../src/mcp/agent-browser.js";
import { CANARY_TITLE, CANARY_URL, QUIET_LIMIT_MS, QUIET_LIMIT_TURNS, QUIET_MS, RESOLVE_TIMEOUT_MS, SOCKETS_PER_TURN, startGateway, type Gateway } from "../src/mcp/gateway.js";
import { GrantError, parseGrant, parseOrigin } from "../src/mcp/grant.js";
import { LIMITS, Navigator, type NavigateResult } from "../src/mcp/navigator.js";
import { parsePageContent, withRobotsHeader } from "../src/mcp/page.js";
import { drivePage, INTERRUPTED_ATTEMPTS, openWithRetry } from "../src/mcp/playwright.js";
import { cli, connectTestRemote, deadOrigin, fakeSession, listen, madeUpPages, pagesAboutThemselves, REPO, startRemoteChromium, TEST_REMOTE, type RemoteChromium, type Site } from "./mcp-helpers.js";

/**
 * The MCP server, from the outside: a real MCP client starts `navvi mcp` over
 * stdio and reads made-up pages from a server in this file. A second server,
 * the outsider, stands for every origin that was not granted; it counts what
 * reaches it, and the count has to stay at zero.
 *
 * The browser is the one `NAVVI_BROWSER` names (Camoufox when it is unset), so
 * the same file proves both drivers. With `NAVVI_TEST_PROVIDER=test-remote` the
 * client tests run once more against a Chromium this file starts by itself and
 * the server only attaches to: the same pages and the same grant, with the outcomes the Playwright driver gives.
 */

let outsider: Site;
let site: Site;
/** A second granted origin, named in the tags of pages that say something about themselves. It counts what reaches it. */
let neighbour: Site;
/** Answers held until the service worker of `/worker` has made both its requests. */
const afterWorker: Array<() => void> = [];

const pages = madeUpPages(() => outsider, afterWorker);

const settle = (ms: number) => new Promise((done) => setTimeout(done, ms));

// ------------------------------------------------------------------ grant

describe("the grant", () => {
  it("takes exact origins and normalizes them", () => {
    expect(parseOrigin("https://Example.com")).toBe("https://example.com");
    expect(parseOrigin("https://example.com/")).toBe("https://example.com");
    expect(parseOrigin("https://example.com:443")).toBe("https://example.com");
    expect(parseOrigin("http://example.com:8080")).toBe("http://example.com:8080");
  });

  it.each([
    ["a pattern", "https://*.example.com"],
    ["a bare star", "*"],
    ["a path", "https://example.com/docs"],
    ["a path that normalizes away", "https://example.com/a/.."],
    ["a query", "https://example.com?x=1"],
    ["a fragment", "https://example.com#top"],
    ["credentials", "https://user:secret@example.com"],
    ["no scheme", "example.com"],
    ["another scheme", "file:///etc/passwd"],
    ["an empty value", ""],
  ])("refuses %s", (_what, value) => {
    expect(() => parseOrigin(value)).toThrow(GrantError);
  });

  it("is never empty and never covers a private host that was not named", () => {
    expect(() => parseGrant([])).toThrow(/at least one --allow-origin/);
    expect(() => parseGrant(["http://127.0.0.1:8080"])).toThrow(/--allow-private-host 127\.0\.0\.1/);
    expect(() => parseGrant(["http://localhost:8080"])).toThrow(/--allow-private-host localhost/);
    expect(() => parseGrant(["http://169.254.169.254"])).toThrow(GrantError);
    expect(parseGrant(["http://127.0.0.1:8080"], ["127.0.0.1"]).origins).toEqual(["http://127.0.0.1:8080"]);
  });
});

// ---------------------------------------------------------------- gateway

/** One request through the gateway, the way a browser's proxy setting sends it. */
function viaGateway(gateway: Gateway, url: string): Promise<{ status: number; body: string }> {
  const proxy = new URL(gateway.url);
  return new Promise((done, failed) => {
    const req = http.request({ host: proxy.hostname, port: proxy.port, method: "GET", path: url, headers: { host: new URL(url).host } }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => done({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", failed);
    req.end();
  });
}

/** A CONNECT through the gateway; resolves with the status line and, when the tunnel opened, the answer to one GET sent through it. */
function tunnel(gateway: Gateway, endpoint: string, path = "/tides"): Promise<{ status: number; answer: string }> {
  const proxy = new URL(gateway.url);
  return new Promise((done, failed) => {
    const socket = net.connect(Number(proxy.port), proxy.hostname, () => socket.write(`CONNECT ${endpoint} HTTP/1.1\r\nHost: ${endpoint}\r\n\r\n`));
    let buffer = "";
    let status = 0;
    socket.on("data", (chunk) => {
      buffer += chunk;
      if (status === 0 && buffer.includes("\r\n\r\n")) {
        status = Number(buffer.split(" ")[1]);
        buffer = buffer.slice(buffer.indexOf("\r\n\r\n") + 4);
        if (status === 200) socket.write(`GET ${path} HTTP/1.1\r\nHost: ${endpoint}\r\nConnection: close\r\n\r\n`);
      }
    });
    socket.on("close", () => done({ status, answer: buffer }));
    socket.on("error", failed);
  });
}

/**
 * Holds this process, the gateway's own, still while another one connects to the gateway's port, once for each URL, and
 * sends its request; for an empty URL it only connects. With `open`, a connection of the test's own, it sends the first
 * request on that one. It ends when the system shows all of it waiting on the port, and `longer` ms after that. Nothing
 * runs here until then, so all of it is unread.
 */
function standStill(gateway: Gateway, urls: string[], open?: net.Socket, longer = 0): void {
  const args = [resolve(REPO, "tests/stand-still.mjs"), new URL(gateway.url).port, String(open?.localPort ?? "-"), String(longer), ...urls];
  // The other process writes to the connection itself, as its descriptor 3: this one could not finish a write while it waits.
  const descriptor = (open as unknown as { _handle: { fd: number } } | undefined)?._handle.fd;
  execFileSync(process.execPath, args, { timeout: 30_000, stdio: ["ignore", "ignore", "inherit", ...(descriptor === undefined ? [] : [descriptor])] });
}

/** Lets the event loop go round: sockets are read, and what waits for that goes on. No time passes on a test's clock. */
const turns = async (count = 10): Promise<void> => {
  for (let turn = 0; turn < count; turn += 1) await new Promise((done) => setImmediate(done));
};

describe("the gateway", () => {
  let gateway: Gateway;
  /** The gateway's clock is the test's: its waits pass when the test says so, and no faster or slower on a busy machine. Sockets stay real. */
  const testClock = () => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  afterEach(() => void vi.useRealTimers());
  beforeAll(async () => {
    outsider = await listen((_req, res) => res.end("outside"));
    site = await listen(pages);
  });
  afterAll(async () => {
    await gateway?.close();
    await site.close();
    await outsider.close();
  });

  it("forwards a request to a granted origin", async () => {
    gateway = await startGateway(parseGrant([site.origin], ["127.0.0.1"]));
    const answer = await viaGateway(gateway, `${site.origin}/tides`);
    expect(answer.status).toBe(200);
    expect(answer.body).toContain("High water at noon.");
  });

  it("answers for any other origin itself, with nothing sent there", async () => {
    const before = outsider.seen.length;
    const answer = await viaGateway(gateway, `${outsider.origin}/anything`);
    expect(answer).toEqual({ status: 403, body: "" });
    expect((await tunnel(gateway, new URL(outsider.origin).host)).status).toBe(403);
    expect((await tunnel(gateway, "example.com:443")).status).toBe(403);
    expect(outsider.seen.length).toBe(before);
  });

  it("opens a tunnel only to a granted host and port", async () => {
    const opened = await tunnel(gateway, new URL(site.origin).host);
    expect(opened.status).toBe(200);
    expect(opened.answer).toContain("High water at noon.");
  });

  it("serves its own readiness page and nothing else on that name", async () => {
    expect((await viaGateway(gateway, CANARY_URL)).body).toContain(CANARY_TITLE);
    expect((await viaGateway(gateway, CANARY_URL.replace("/ready", "/other"))).status).toBe(403);
  });

  it("is not a web server: a request that names no origin is refused", async () => {
    const proxy = new URL(gateway.url);
    const answer = await new Promise<number>((done, failed) => {
      http.get({ host: proxy.hostname, port: proxy.port, path: "/tides" }, (res) => done(res.statusCode ?? 0)).on("error", failed);
    });
    expect(answer).toBe(400);
  });

  it("refuses a granted name that resolves to a private address, and connects to the address it checked", async () => {
    const port = new URL(site.origin).port;
    const named = `http://harbour.example:${port}`;
    const toLoopback = async () => ["127.0.0.1"];
    const before = site.seen.length;

    const strict = await startGateway(parseGrant([named]), toLoopback);
    expect((await viaGateway(strict, `${named}/tides`)).status).toBe(403);
    expect((await tunnel(strict, `harbour.example:${port}`)).status).toBe(403);
    await strict.close();
    expect(site.seen.length).toBe(before);

    const mixed = await startGateway(parseGrant([named]), async () => ["93.184.216.34", "10.0.0.8"]);
    expect((await viaGateway(mixed, `${named}/tides`)).status).toBe(403);
    await mixed.close();

    const unresolved = await startGateway(parseGrant([named]), async () => {
      throw new Error("no such name");
    });
    expect((await viaGateway(unresolved, `${named}/tides`)).status).toBe(502);
    await unresolved.close();

    const allowed = await startGateway(parseGrant([named], ["harbour.example"]), toLoopback);
    const answer = await viaGateway(allowed, `${named}/tides`);
    await allowed.close();
    expect(answer.status).toBe(200);
    expect(answer.body).toContain("High water at noon.");
  });

  it("tells the navigator about a granted part it refused, so the page is not complete", async () => {
    const port = new URL(site.origin).port;
    const parts = `http://parts.example:${port}`;
    const grant = parseGrant([site.origin, parts], ["127.0.0.1"]);
    // parts.example is granted by name, resolves to loopback, and was not named as a private host.
    const guarded = await startGateway(grant, async () => ["127.0.0.1"]);
    const before = site.seen.length;
    const driver: PageDriver = {
      browser: "chromium",
      name: "agent-browser",
      // A page that asks for one part from the other granted origin, the way a browser would: through the gateway.
      async read(url) {
        const requests = [url];
        if (url.endsWith("/with-part")) {
          requests.push(`${parts}/tides`);
          expect((await viaGateway(guarded, `${parts}/tides`)).status).toBe(403);
        }
        return { url, status: 200, title: "T", text: "some text", links: [], requests };
      },
      async close() {
        return "ended";
      },
    };
    const navigator = new Navigator({ grant, start: async () => fakeSession(driver), watch: guarded.watch });
    const page = await navigator.navigate({ operation: "read", url: `${site.origin}/with-part` });
    expect(page).toMatchObject({ outcome: "partial", reason: expect.stringContaining("parts.example") });
    expect(page.reason).toContain("resolves to a private address");
    // The refusal belonged to that read; the next page asked for nothing that was refused.
    expect(await navigator.navigate({ operation: "read", url: `${site.origin}/alone` })).toMatchObject({ outcome: "complete" });
    // A refusal from between two reads is not counted against the next.
    expect((await viaGateway(guarded, `${parts}/tides`)).status).toBe(403);
    expect(await navigator.navigate({ operation: "read", url: `${site.origin}/alone` })).toMatchObject({ outcome: "complete" });
    await guarded.close();
    expect(site.seen.length).toBe(before);
  });

  it("counts a request the page starts after it has loaded, because the driver waits for a quiet moment", async () => {
    const grant = parseGrant([site.origin], ["127.0.0.1"]);
    const watched = await startGateway(grant, undefined, { quietMs: 300, quietLimitMs: 2_000 });
    const before = outsider.seen.length;
    let late: Promise<unknown> | undefined;
    const driver: PageDriver = {
      browser: "chromium",
      name: "agent-browser",
      async read(url) {
        const requests = [url];
        // The page has loaded; a tenth of a second later a script of it asks the other origin for something.
        if (url.endsWith("/asks-late")) {
          late = settle(100).then(() => {
            requests.push(`${outsider.origin}/late`);
            return viaGateway(watched, `${outsider.origin}/late`);
          });
        }
        // A driver takes the page's text, and the list of what it asked for, when the gateway says the browser is quiet.
        await watched.quiet();
        return { url, status: 200, title: "T", text: "some text", links: [], requests: [...requests] };
      },
      async close() {
        return "ended";
      },
    };
    const navigator = new Navigator({ grant, start: async () => fakeSession(driver), watch: watched.watch });
    expect(await navigator.navigate({ operation: "read", url: `${site.origin}/asks-late` })).toMatchObject({ outcome: "partial", refused: [outsider.origin] });
    await late;
    await watched.close();
    expect(outsider.seen.length).toBe(before);
  });

  it("is quiet when nothing new has arrived for a while, and at its limit when a page never stops asking", async () => {
    testClock();
    const quick = await startGateway(parseGrant([site.origin], ["127.0.0.1"]), undefined, { quietMs: 200, quietLimitMs: 1_000 });
    onTestFinished(() => quick.close());
    const before = site.seen.length;
    /** How long the gateway takes to say it is quiet, when the browser asks at the named times after the call. */
    const quietAfter = async (asksAt: (ms: number) => boolean): Promise<number | undefined> => {
      const started = Date.now();
      let took: number | undefined;
      void quick.quiet().then(() => (took = Date.now() - started));
      for (let ms = 10; ms <= 2_000; ms += 10) {
        await vi.advanceTimersByTimeAsync(10);
        await turns();
        if (took !== undefined) return took;
        // Answered before the clock goes on, so no request is left on its way when the test ends.
        if (asksAt(ms)) expect((await viaGateway(quick, `${site.origin}/tides`)).status).toBe(200);
      }
      return undefined;
    };
    // Nothing has arrived: the moment comes as soon as it can, counted from the call.
    expect(await quietAfter(() => false)).toBe(200);
    // A request that arrives during the wait moves the moment.
    expect(await quietAfter((ms) => ms === 100)).toBe(300);
    // A page that keeps asking holds its read no longer than the limit.
    expect(await quietAfter((ms) => ms % 50 === 0)).toBe(1_000);
    expect([QUIET_MS, QUIET_LIMIT_MS]).toEqual([500, 3_000]);
    await quick.close();
    // The one request, and the nineteen of the page that kept asking.
    expect(site.seen.length).toBe(before + 20);
  });

  it("is not quiet while a request waits for its decision", async () => {
    testClock();
    const port = new URL(site.origin).port;
    const named = `http://harbour.example:${port}`;
    const before = site.seen.length;
    let arrived: () => void = () => undefined;
    const lookupStarted = new Promise<void>((done) => (arrived = done));
    // The name resolves when the test says so, to loopback, which was not allowed: the request is refused when it has.
    let resolveName: () => void = () => undefined;
    const slow = await startGateway(
      parseGrant([named]),
      () => {
        arrived();
        return new Promise((done) => (resolveName = () => done(["127.0.0.1"])));
      },
      { quietMs: 100, quietLimitMs: 2_000 },
    );
    const undecided = viaGateway(slow, `${named}/tides`);
    // Also when the test fails, at any point: closing the gateway ends the request, and nothing is left for the next test.
    onTestFinished(async () => {
      resolveName();
      await slow.close();
      await undecided.catch(() => undefined);
    });
    // A request that fails before its name is looked up fails the test here.
    await Promise.race([lookupStarted, undecided]);
    // Longer than the quiet time after the request arrived, and it is still undecided.
    await vi.advanceTimersByTimeAsync(200);
    let quiet = false;
    void slow.quiet().then(() => (quiet = true));
    // Counting arrivals alone, the moment would have come after 100.
    await vi.advanceTimersByTimeAsync(1_000);
    await turns();
    expect(quiet).toBe(false);
    resolveName();
    expect((await undecided).status).toBe(403);
    await vi.advanceTimersByTimeAsync(100);
    await turns();
    expect(quiet).toBe(true);
    await slow.close();
    expect(site.seen.length).toBe(before);
  });

  describe("when its own process has stood still", () => {
    /** To where a real timer could run. Never in the middle of reading sockets: a `setImmediate` from there comes before they are read again. */
    const outOfCallback = () => turns(1);
    /** A connection of the test's own that the gateway has accepted: it has answered on it. */
    const accepted = async (stood: Gateway) => {
      const socket = net.connect(Number(new URL(stood.url).port), "127.0.0.1");
      onTestFinished(() => void socket.destroy());
      const answered = new Promise((done, failed) => socket.once("data", done).once("error", failed));
      socket.write(`GET ${CANARY_URL} HTTP/1.1\r\nHost: navvi-gateway.invalid\r\n\r\n`);
      await answered;
      await outOfCallback();
      return socket;
    };
    /** A gateway with 200 ms of quiet and a limit of 1,000, and what it did, in order: read a request, by its name, or said it is quiet. */
    const still = async (quietLimitTurns?: number) => {
      testClock();
      const order: string[] = [];
      const names = ["one", ...Array.from({ length: 119 }, (_, index) => `other-${index}`)];
      const stood = await startGateway(
        parseGrant(names.map((name) => `http://${name}.example`)),
        async (host) => {
          order.push(host.replace(".example", ""));
          // Refused, so nothing is connected.
          return ["127.0.0.1"];
        },
        { quietMs: 200, quietLimitMs: 1_000, quietLimitTurns },
      );
      onTestFinished(() => stood.close());
      await outOfCallback();
      const quiet = stood.quiet().then(() => void order.push("quiet"));
      return { stood, order, quiet, urls: names.map((name) => `http://${name}.example/`) };
    };

    it("reads a request that was already waiting before it says it is quiet, and waits again", async () => {
      const { stood, order, quiet, urls } = await still();
      standStill(stood, urls.slice(0, 1));
      // The wait is over before anything was read: the timer runs first.
      vi.advanceTimersByTime(200);
      await turns();
      expect(order).toEqual(["one"]);
      vi.advanceTimersByTime(199);
      await turns();
      expect(order).toEqual(["one"]);
      vi.advanceTimersByTime(1);
      await quiet;
      expect(order).toEqual(["one", "quiet"]);
    });

    it("reads a request that was waiting on a connection opened before", async () => {
      const { stood, order, quiet, urls } = await still();
      standStill(stood, urls.slice(0, 1), await accepted(stood));
      vi.advanceTimersByTime(200);
      await turns();
      expect(order).toEqual(["one"]);
      vi.advanceTimersByTime(199);
      await turns();
      expect(order).toEqual(["one"]);
      vi.advanceTimersByTime(1);
      await quiet;
      expect(order).toEqual(["one", "quiet"]);
    });

    it("reads a request on a connection that has been idle for longer than Node keeps one open", async () => {
      // Node closes an idle connection from a timer of its own, after five seconds unless told otherwise. Here it starts
      // from 100 ms, to which some versions add a second of their own, so standing still for longer than both is quick;
      // standing still for longer yet changes nothing.
      const create = http.createServer;
      const short = { keepAliveTimeout: 100, keepAliveTimeoutBuffer: 0 } as http.ServerOptions;
      let server: http.Server | undefined;
      const spy = vi.spyOn(http, "createServer").mockImplementationOnce(((listener: http.RequestListener) => (server = create(short, listener))) as typeof http.createServer);
      onTestFinished(() => spy.mockRestore());
      const { stood, order, quiet, urls } = await still();
      const socket = await accepted(stood);
      standStill(stood, urls.slice(0, 1), socket, 1_500);
      vi.advanceTimersByTime(200);
      await turns();
      expect(order).toEqual(["one"]);
      vi.advanceTimersByTime(200);
      await quiet;
      expect(order).toEqual(["one", "quiet"]);
      // None at all: a longer one would be the same fault after a longer stall.
      expect(server?.keepAliveTimeout).toBe(0);
    });

    it("reads a request on a connection that was opened in advance, longer ago than Node waits for one", async () => {
      // Node looks every 30 seconds for connections whose headers have not come within a minute, or whose request has not
      // within five, and closes them; one that has sent nothing yet is among them. Here it looks every second and waits
      // 100 ms, so its look comes due while the process stands still for longer than that.
      const create = http.createServer;
      const short: http.ServerOptions = { connectionsCheckingInterval: 1_000, headersTimeout: 100, requestTimeout: 100 };
      let server: http.Server | undefined;
      const spy = vi.spyOn(http, "createServer").mockImplementationOnce(((listener: http.RequestListener) => (server = create(short, listener))) as typeof http.createServer);
      onTestFinished(() => spy.mockRestore());
      const { stood, order, quiet, urls } = await still();
      const taken = new Promise((done) => server?.once("connection", done));
      const socket = net.connect(Number(new URL(stood.url).port), "127.0.0.1");
      onTestFinished(() => void socket.destroy());
      await Promise.all([taken, new Promise((done, failed) => socket.once("connect", done).once("error", failed))]);
      await outOfCallback();
      standStill(stood, urls.slice(0, 1), socket, 1_500);
      vi.advanceTimersByTime(200);
      await turns();
      expect(order).toEqual(["one"]);
      vi.advanceTimersByTime(200);
      await quiet;
      expect(order).toEqual(["one", "quiet"]);
      // Neither at all: a longer one would be the same fault on a connection that was opened earlier.
      expect(server?.headersTimeout).toBe(0);
      expect(server?.requestTimeout).toBe(0);
    });

    it("counts a connection that was waiting, before its request has come", async () => {
      const { stood, order, quiet } = await still();
      standStill(stood, [""]);
      vi.advanceTimersByTime(200);
      await turns();
      vi.advanceTimersByTime(199);
      await turns();
      expect(order).toEqual([]);
      vi.advanceTimersByTime(1);
      await quiet;
      expect(order).toEqual(["quiet"]);
    });

    it("reads every request that was waiting when its limit has passed too, and then waits no longer", async () => {
      const { stood, order, quiet, urls } = await still();
      standStill(stood, urls);
      vi.advanceTimersByTime(1_000);
      await quiet;
      expect(order).toHaveLength(121);
      expect(order.at(-1)).toBe("quiet");
    });

    it("says it is quiet past its limit although every turn still brings something new", async () => {
      const { stood, order, quiet, urls } = await still(20);
      standStill(stood, urls.slice(0, 50));
      vi.advanceTimersByTime(1_000);
      await quiet;
      // Each turn accepts one connection and reads the one before: after twenty, nineteen requests, and more are waiting.
      expect(order.indexOf("quiet")).toBe(19);
      // What it has when nothing is set covers the connections macOS can hold for the port, the longest queue, and the last one's request.
      expect(QUIET_LIMIT_TURNS).toBeGreaterThan(1.5 * 511 + 1);
    });

    it("looks once more for every so many open connections, because one turn may not read them all", async () => {
      testClock();
      let reached: () => void = () => undefined;
      // A site that never answers: each request keeps two connections open, the browser's and the one to the site.
      const silent = await listen(() => reached());
      const busy = await startGateway(parseGrant([silent.origin], ["127.0.0.1"]), undefined, { quietMs: 200, quietLimitMs: 1_000, socketsPerTurn: 10 });
      const proxy = new URL(busy.url);
      const asked: http.ClientRequest[] = [];
      onTestFinished(async () => {
        for (const request of asked) request.destroy();
        await busy.close();
        await silent.close();
      });
      for (let count = 0; count < 20; count += 1) {
        const arrived = new Promise<void>((done) => (reached = done));
        const request = http.get({ host: proxy.hostname, port: proxy.port, path: `${silent.origin}/`, agent: false });
        request.on("error", () => undefined);
        asked.push(request);
        await arrived;
      }
      await outOfCallback();
      let looked = 0;
      let quiet = false;
      const look = () => {
        if (quiet) return;
        looked += 1;
        setImmediate(look);
      };
      const said = busy.quiet().then(() => (quiet = true));
      // The browser's connections close as the gateway looks: what was open when it began still counts.
      for (const request of asked) request.destroy();
      vi.advanceTimersByTime(200);
      setImmediate(look);
      await said;
      // Forty connections: once, and once more for every ten.
      expect(looked).toBe(5);
      // What it has when nothing is set: a turn has room for two events of each.
      expect(2 * SOCKETS_PER_TURN).toBeLessThan(1_024 / 2);
    });
  });
});

describe("a gateway decision that takes time", () => {
  it("is counted for the read in which the request arrived, not the next", async () => {
    const local = await listen(pages);
    const port = new URL(local.origin).port;
    const parts = `http://parts.example:${port}`;
    const grant = parseGrant([local.origin, parts], ["127.0.0.1"]);
    // The name takes a while to resolve: longer than the driver takes to hand back its capture.
    let resolved = 0;
    let arrived: () => void = () => undefined;
    const lookupStarted = new Promise<void>((done) => (arrived = done));
    const slow = await startGateway(grant, async () => {
      arrived();
      await settle(300);
      resolved += 1;
      return ["127.0.0.1"];
    });
    let part: Promise<{ status: number; body: string }> | undefined;
    const driver: PageDriver = {
      browser: "chromium",
      name: "agent-browser",
      async read(url) {
        // The page asks for its part and the capture is taken before the gateway has decided.
        if (url.endsWith("/with-part")) {
          part = viaGateway(slow, `${parts}/tides`);
          // The request has reached the gateway, and its name has not resolved yet.
          await lookupStarted;
          expect(resolved).toBe(0);
        }
        return { url, status: 200, title: "T", text: "some text", links: [], requests: [url] };
      },
      async close() {
        return "ended";
      },
    };
    const navigator = new Navigator({ grant, start: async () => fakeSession(driver), watch: slow.watch });
    const first = await navigator.navigate({ operation: "read", url: `${local.origin}/with-part` });
    // The result waited for the decision.
    expect(resolved).toBe(1);
    expect(first).toMatchObject({ outcome: "partial", reason: expect.stringContaining("parts.example") });
    expect(await navigator.navigate({ operation: "read", url: `${local.origin}/alone` })).toMatchObject({ outcome: "complete" });
    expect((await part)!.status).toBe(403);
    await slow.close();
    await local.close();
    expect(local.seen).toEqual([]);
  });
});

describe("a name that never resolves", () => {
  it("is refused when its time is up, and holds neither the read, the next one nor close", async () => {
    const local = await listen(pages);
    const port = new URL(local.origin).port;
    const parts = `http://parts.example:${port}`;
    // parts.example may resolve to loopback here, so only the time limit stands between a late answer and a connection.
    const grant = parseGrant([local.origin, parts], ["127.0.0.1", "parts.example"]);
    const prompt = await startGateway(grant, async () => ["127.0.0.1"], { resolveTimeoutMs: 200 });
    expect((await viaGateway(prompt, `${parts}/tides`)).status).toBe(200);
    await prompt.close();
    expect(local.seen).toEqual(["GET /tides"]);
    let arrived: () => void = () => undefined;
    const lookupStarted = new Promise<void>((done) => (arrived = done));
    let answer: (addresses: string[]) => void = () => undefined;
    const stalled = await startGateway(
      grant,
      () => {
        arrived();
        return new Promise<string[]>((done) => (answer = done));
      },
      { resolveTimeoutMs: 200 },
    );
    let part: Promise<{ status: number; body: string }> | undefined;
    let closed = 0;
    const driver: PageDriver = {
      browser: "chromium",
      name: "agent-browser",
      async read(url) {
        if (url.endsWith("/with-part")) {
          part = viaGateway(stalled, `${parts}/tides`);
          await lookupStarted;
        }
        return { url, status: 200, title: "T", text: "some text", links: [], requests: [url] };
      },
      async close() {
        closed += 1;
        return "ended";
      },
    };
    const navigator = new Navigator({ grant, start: async () => fakeSession(driver), watch: stalled.watch });
    const started = Date.now();
    expect(await navigator.navigate({ operation: "read", url: `${local.origin}/with-part` })).toMatchObject({ outcome: "partial", reason: expect.stringContaining("parts.example") });
    expect((await part)!.status).toBe(502);
    expect(await navigator.navigate({ operation: "read", url: `${local.origin}/alone` })).toMatchObject({ outcome: "complete" });
    expect(await navigator.navigate({ operation: "close" })).toMatchObject({ outcome: "complete" });
    expect(closed).toBe(1);
    expect(Date.now() - started).toBeLessThan(5_000);
    // The answer comes after all: nothing is connected for it.
    answer(["127.0.0.1"]);
    await settle(100);
    expect(local.seen).toEqual(["GET /tides"]);
    expect(RESOLVE_TIMEOUT_MS).toBe(10_000);
    await stalled.close();
    await local.close();
  });
});

// -------------------------------------------------------------- navigator

/** A driver that answers from a table and counts what it was asked. */
function fakeDriver(captures: Record<string, Partial<PageCapture> | Error>): { driver: PageDriver; asked: string[]; closed: () => number } {
  const asked: string[] = [];
  let closed = 0;
  const driver: PageDriver = {
    browser: "chromium",
    name: "agent-browser",
    async read(url) {
      asked.push(url);
      const capture = captures[url];
      if (capture instanceof Error) throw capture;
      return { url, status: 200, title: "T", text: "some text", links: [], requests: [url], ...capture };
    },
    async close() {
      closed += 1;
      return "ended";
    },
  };
  return { driver, asked, closed: () => closed };
}

describe("the navigator's outcomes", () => {
  it("has the limits the README states", () => {
    expect(LIMITS).toEqual({ textChars: 20_000, links: 200, linkTextChars: 200, headings: 100, headingChars: 200, tags: 100, tagChars: 2_000, pageChars: 20_000 });
  });

  const grant = parseGrant(["https://a.example"]);
  const make = (captures: Record<string, Partial<PageCapture> | Error>) => {
    const fake = fakeDriver(captures);
    return { ...fake, navigator: new Navigator({ grant, start: async () => fakeSession(fake.driver) }) };
  };
  const read = (navigator: Navigator, url: string) => navigator.navigate({ operation: "read", url });

  it("never asks the browser for an address outside the grant", async () => {
    const { navigator, asked } = make({});
    for (const url of ["https://b.example/", "http://a.example/", "https://a.example:8443/", "https://sub.a.example/", "https://a.example.evil.example/", "file:///etc/passwd", "javascript:alert(1)", "data:text/html,hi", "not a url", "https://user:pw@a.example/"]) {
      const result = await read(navigator, url);
      expect(result.outcome, url).toBe("denied");
      expect(result.granted, url).toEqual(["https://a.example"]);
    }
    expect(asked).toEqual([]);
    expect((await read(navigator, "https://user:pw@a.example/")).source).not.toContain("pw");
  });

  it("calls a page complete only when it loaded, has text and nothing was refused or cut", async () => {
    const { navigator } = make({
      "https://a.example/ok": {},
      "https://a.example/empty": { text: "  \n " },
      "https://a.example/no-status": { status: null },
      "https://a.example/borrowed": { requests: ["https://a.example/borrowed", "https://cdn.example/app.js", "wss://live.example/feed", "data:image/png;base64,AAAA"] },
      "https://a.example/long": { text: "x".repeat(LIMITS.textChars + 1) },
      "https://a.example/many": { links: Array.from({ length: LIMITS.links + 1 }, (_, i) => ({ text: `l${i}`, url: `https://a.example/${i}` })) },
      "https://a.example/label": { links: [{ text: "n".repeat(LIMITS.linkTextChars + 1), url: "https://a.example/a" }, { text: "n".repeat(LIMITS.linkTextChars), url: "https://a.example/b" }] },
      "https://a.example/multiple": { status: 300 },
      // A driver that cut says so; what is left is inside the limit and tells nothing.
      "https://a.example/cut-text": { text: "x".repeat(LIMITS.textChars), textCut: true },
      "https://a.example/cut-links": { links: [{ text: "one", url: "https://a.example/1" }], linksCut: true },
      "https://a.example/cut-label": { links: [{ text: "n".repeat(LIMITS.linkTextChars), url: "https://a.example/1", cut: true }] },
      "https://a.example/at-limits": { text: "x".repeat(LIMITS.textChars), links: Array.from({ length: LIMITS.links }, (_, i) => ({ text: "n".repeat(LIMITS.linkTextChars), url: `https://a.example/${i}` })) },
    });
    expect(await read(navigator, "https://a.example/ok")).toMatchObject({ outcome: "complete", source: "https://a.example/ok", status: 200, text: "some text" });
    expect((await read(navigator, "https://a.example/ok")).reason).toBeUndefined();
    expect(await read(navigator, "https://a.example/empty")).toMatchObject({ outcome: "partial", text: "", reason: expect.stringContaining("no visible text") });
    expect(await read(navigator, "https://a.example/no-status")).toMatchObject({ outcome: "partial", reason: expect.stringContaining("status") });
    expect(await read(navigator, "https://a.example/borrowed")).toMatchObject({ outcome: "partial", refused: ["https://cdn.example", "https://live.example"] });
    const long = await read(navigator, "https://a.example/long");
    expect(long).toMatchObject({ outcome: "partial", reason: expect.stringContaining("cut") });
    expect(long.text).toHaveLength(LIMITS.textChars);
    const many = await read(navigator, "https://a.example/many");
    expect(many).toMatchObject({ outcome: "partial", reason: expect.stringContaining("links were cut") });
    expect(many.links).toHaveLength(LIMITS.links);
    const label = await read(navigator, "https://a.example/label");
    expect(label).toMatchObject({ outcome: "partial", reason: "a link's text was cut at 200 characters" });
    expect(label.links!.map((link) => link.text.length)).toEqual([200, 200]);
    expect(await read(navigator, "https://a.example/cut-text")).toMatchObject({ outcome: "partial", reason: "the text was cut at 20000 characters" });
    expect(await read(navigator, "https://a.example/cut-links")).toMatchObject({ outcome: "partial", reason: "the links were cut at 200" });
    expect(await read(navigator, "https://a.example/cut-label")).toMatchObject({ outcome: "partial", reason: "a link's text was cut at 200 characters" });
    // Exactly at every limit, nothing was cut.
    expect(await read(navigator, "https://a.example/at-limits")).toMatchObject({ outcome: "complete" });
    // Any status below 400 is an answer; the page's text is what it is judged on.
    expect(await read(navigator, "https://a.example/multiple")).toMatchObject({ outcome: "complete", status: 300 });
  });

  it("calls a page blocked when it failed, and denied when a redirect left the grant", async () => {
    const { navigator, closed } = make({
      "https://a.example/500": { status: 500, text: "Internal error page with plenty of text" },
      "https://a.example/down": { failure: "net::ERR_CONNECTION_REFUSED", status: null, text: "" },
      "https://a.example/away": { url: "https://b.example/landed", status: 403, text: "" },
      "https://a.example/away-failed": { url: "https://b.example/landed", status: null, failure: "net::ERR_TUNNEL_CONNECTION_FAILED" },
      "https://a.example/moved": { url: "https://a.example/new" },
      "https://a.example/crash": new DriverError("Chromium is not downloaded. Run `npx playwright@1.60.0 install chromium` and start again."),
      "https://a.example/bug": new TypeError("cannot read properties of undefined\n    at somewhere"),
    });
    expect(await read(navigator, "https://a.example/500")).toMatchObject({ outcome: "blocked", status: 500 });
    expect((await read(navigator, "https://a.example/500")).text).toBeUndefined();
    expect(await read(navigator, "https://a.example/down")).toMatchObject({ outcome: "blocked", reason: expect.stringContaining("ERR_CONNECTION_REFUSED") });
    for (const url of ["https://a.example/away", "https://a.example/away-failed"]) {
      const away = await read(navigator, url);
      expect(away).toMatchObject({ outcome: "denied", source: url, reason: expect.stringContaining("https://b.example") });
      expect(away.text).toBeUndefined();
    }
    expect(await read(navigator, "https://a.example/moved")).toMatchObject({ outcome: "complete", source: "https://a.example/moved", url: "https://a.example/new" });
    expect(await read(navigator, "https://a.example/crash")).toMatchObject({ outcome: "blocked", reason: expect.stringContaining("npx playwright@1.60.0 install chromium") });
    const bug = await read(navigator, "https://a.example/bug");
    expect(bug).toMatchObject({ outcome: "blocked", reason: "the browser failed: cannot read properties of undefined" });
    expect(closed()).toBe(2);
  });

  it("follows only a link of the page last read, and only inside the grant", async () => {
    const { navigator, asked } = make({
      "https://a.example/": { links: [{ text: "In", url: "https://a.example/in" }, { text: "Out", url: "https://b.example/out" }, { text: "Mail", url: "mailto:x@a.example" }] },
      "https://a.example/in": {},
    });
    const first = await read(navigator, "https://a.example/");
    expect(first.links).toEqual([
      { ref: "p1-l1", text: "In", url: "https://a.example/in", granted: true },
      { ref: "p1-l2", text: "Out", url: "https://b.example/out", granted: false },
    ]);
    expect(await navigator.navigate({ operation: "follow", ref: "p1-l2" })).toMatchObject({ outcome: "denied", source: "https://b.example/out" });
    expect(await navigator.navigate({ operation: "follow", ref: "p1-l1" })).toMatchObject({ outcome: "complete", source: "https://a.example/in" });
    for (const ref of ["p1-l1", "p9-l9", "a[href]", "../../etc"]) {
      expect(await navigator.navigate({ operation: "follow", ref }), ref).toMatchObject({ outcome: "denied", reason: expect.stringContaining("not a link of the page last read") });
    }
    expect(await navigator.navigate({ operation: "follow" })).toMatchObject({ outcome: "denied" });
    expect(await navigator.navigate({ operation: "read" })).toMatchObject({ outcome: "denied" });
    expect(asked).toEqual(["https://a.example/", "https://a.example/in"]);
  });
});

// ------------------------------------------------- the page script's answer

describe("what the page script says", () => {
  it("is read as data, whatever shape it has", () => {
    const empty = { url: "", title: "", text: "", textCut: false, links: [], linksCut: false };
    for (const answer of [undefined, null, 7, { text: "not sent as a string", page: { words: 1 } }, "not json", "[1,2]", '"text"', { text: 7, links: "x", textCut: "yes" }]) expect(parsePageContent(answer), String(answer)).toEqual(empty);
    expect(parsePageContent(JSON.stringify({ url: "https://a.example/", title: "T", text: "words", textCut: true, linksCut: true, links: [{ text: "in", url: "https://a.example/in", cut: true }, { text: 1, url: "x" }, null, { text: "no cut said", url: "https://a.example/b" }] }))).toEqual({
      url: "https://a.example/",
      title: "T",
      text: "words",
      textCut: true,
      linksCut: true,
      links: [{ text: "in", url: "https://a.example/in", cut: true }, { text: "no cut said", url: "https://a.example/b", cut: false }],
    });
  });
});

describe("what a page says about itself, as data", () => {
  const facts = (page: unknown) => parsePageContent(JSON.stringify({ text: "words", page })).page;

  it("is checked field by field: what is not right is left out, and the rest stays", () => {
    for (const page of [undefined, null, 7, "text", []]) expect(facts(page), String(page)).toBeUndefined();
    expect(facts({})).toEqual({});
    expect(facts({ language: 7, canonical: "x", robotsTag: [1, {}, " "], alternates: {}, headings: [null, { level: 4, text: "x" }, { level: "1", text: "x" }, { level: 1, text: "" }], words: 1.5, robotsHeader: "forged", cut: ["forged"] })).toEqual({});
    expect(facts({ language: "en", canonical: ["http://a.test/", 7], robotsTag: ["noindex"], alternates: [{ language: "es", url: "http://a.test/es", more: 1 }, { language: "fr" }], headings: [{ level: 1, text: "One", more: 1 }], words: 0 })).toEqual({
      language: "en", canonical: ["http://a.test/"], robotsTag: ["noindex"], alternates: [{ language: "es", url: "http://a.test/es" }], headings: [{ level: 1, text: "One" }], words: 0,
    });
  });

  it("is capped, and says each cut once", () => {
    const cut = facts({ canonical: Array(101).fill("c".repeat(2_001)), headings: Array(101).fill({ level: 2, text: "h".repeat(201) }) })!;
    expect(cut.canonical).toEqual(Array(100).fill("c".repeat(2_000)));
    expect(cut.headings).toEqual(Array(100).fill({ level: 2, text: "h".repeat(200) }));
    expect(cut.cut).toEqual(["the canonical addresses were cut at 100", "a canonical address was cut at 2000 characters", "the headings were cut at 100", "a heading's text was cut at 200 characters"]);
    expect(facts({ canonical: Array(100).fill("c".repeat(2_000)), headings: Array(100).fill({ level: 2, text: "h".repeat(200) }) })!.cut).toBeUndefined();
  });

  it("is held to 20,000 characters as a whole, filled in order, and says what was left out", () => {
    const report = (page: unknown, header?: string | null) => withRobotsHeader(facts(page), header).page!;
    // Headings come before alternates.
    const headings = Array.from({ length: 100 }, (_, i) => ({ level: 2, text: `${i} ${"h".repeat(100)}` }));
    const alternates = Array.from({ length: 100 }, (_, i) => ({ language: "es", url: `http://a.test/${i}/${"u".repeat(100)}` }));
    const some = report({ language: "en", canonical: ["http://a.test/"], robotsTag: ["noindex"], headings, alternates, words: 7 }, "none");
    expect(some).toMatchObject({ language: "en", canonical: ["http://a.test/"], robotsTag: ["noindex"], robotsHeader: "none", headings, words: 7 });
    const kept = some.alternates!.length;
    expect(kept).toBeGreaterThan(10);
    expect(some.alternates).toEqual(alternates.slice(0, kept));
    expect(some.cut).toEqual([`the alternates after the first ${kept}: left out, because page is held to 20000 characters`]);
    expect(JSON.stringify(some).length).toBeLessThanOrEqual(20_000);
    // Everything at its largest, in characters that JSON writes as six.
    const long = "\u0001".repeat(3_000);
    const most = report({ language: long, canonical: Array(40).fill(long), robotsTag: Array(40).fill(long), headings: Array(40).fill({ level: 1, text: long }), alternates: Array(40).fill({ language: long, url: long }), words: Number.MAX_SAFE_INTEGER }, long);
    expect(JSON.stringify(most).length).toBeLessThanOrEqual(20_000);
    // The header comes first, so nothing else can take its place.
    expect(most).toMatchObject({ robotsHeader: long.slice(0, 2_000), words: Number.MAX_SAFE_INTEGER });
    expect(most.cut).toContain("the language: left out, because page is held to 20000 characters");
    const full = report({ canonical: Array(40).fill("c".repeat(2_000)) }, null);
    expect(full.robotsHeader).toBe("unknown");
    expect(full.canonical).toHaveLength(9);
    expect(full.cut).toEqual(["the canonical addresses after the first 9: left out, because page is held to 20000 characters"]);
    // What fits is whole.
    expect(report({ headings }).cut).toBeUndefined();
  });

  it("is not read from an answer far over what the limits allow", () => {
    expect(parsePageContent(JSON.stringify({ text: "x".repeat(4_000_000) })).text).toHaveLength(4_000_000);
    expect(parsePageContent(JSON.stringify({ text: "x".repeat(5_000_000), page: { words: 1 } }))).toEqual({ url: "", title: "", text: "", textCut: false, links: [], linksCut: false });
  });

  it("tells a robots header that was not there from one the browser did not report", () => {
    expect(withRobotsHeader({ words: 1 }, undefined)).toEqual({ page: { words: 1 } });
    expect(withRobotsHeader({ words: 1 }, null)).toEqual({ page: { words: 1, robotsHeader: "unknown" } });
    expect(withRobotsHeader({ words: 1 }, "noindex\nbot: none")).toEqual({ page: { words: 1, robotsHeader: "noindex, bot: none" } });
    expect(withRobotsHeader({ cut: ["before"] }, "x".repeat(2_001))).toEqual({ page: { robotsHeader: "x".repeat(2_000), cut: ["before", "the robots header was cut at 2000 characters"] } });
    expect(withRobotsHeader(undefined, "noindex")).toEqual({});
    expect(robotsHeaderIn({ "X-Robots-Tag": "noindex" })).toBe("noindex");
    expect(robotsHeaderIn({ "content-type": "text/html" })).toBeUndefined();
    expect(robotsHeaderIn(undefined)).toBeNull();
    // agent-browser keeps 16 KB of headers. It clips the value that does not fit and drops what comes after it,
    // without a word, so a missing one may have been there.
    expect(robotsHeaderIn({ "x-large": "x".repeat(16_329) })).toBeNull();
    expect(robotsHeaderIn({ "x-large": "x".repeat(16_329), "x-robots-tag": "noind" })).toBeNull();
    // It clips a name at 256 bytes, and two names clipped to the same one leave a single header in a small map.
    expect(robotsHeaderIn({ "content-type": "text/html", ["x".repeat(256)]: "1" })).toBeNull();
    expect(robotsHeaderIn({ "content-type": "text/html", ["x".repeat(255)]: "1" })).toBeUndefined();
    // A name clipped to the room that is left has no value, and can take the place of a header of that name.
    expect(robotsHeaderIn({ "content-type": "text/html", "x-r": "" })).toBeNull();
    expect(robotsHeaderIn({ "x-robots-tag": "" })).toBeNull();
  });
});

// ------------------------------------------------ an interrupted navigation

describe("opening a page in Camoufox", () => {
  const interrupted = () => new Error('page.goto: Navigation to "http://a/" is interrupted by another navigation to "http://b/"\nCall log:');
  const answer = { url: "http://a/", status: 200 };

  it("asks again after an interrupted navigation, and gives the answer it then gets", async () => {
    let calls = 0;
    const opened = await openWithRetry(async () => {
      calls += 1;
      if (calls < 3) throw interrupted();
      return answer;
    });
    expect(opened).toEqual({ response: answer });
    expect(calls).toBe(3);
  });

  it("gives up after three attempts, with the failure", async () => {
    let calls = 0;
    const opened = await openWithRetry(async () => {
      calls += 1;
      throw interrupted();
    });
    expect(calls).toBe(3);
    expect(INTERRUPTED_ATTEMPTS).toBe(3);
    expect(opened).toEqual({ response: null, failure: 'page.goto: Navigation to "http://a/" is interrupted by another navigation to "http://b/"' });
  });

  it("does not ask again after any other failure", async () => {
    let calls = 0;
    const opened = await openWithRetry(async () => {
      calls += 1;
      throw new Error("page.goto: NS_ERROR_CONNECTION_REFUSED");
    });
    expect(calls).toBe(1);
    expect(opened).toEqual({ response: null, failure: "page.goto: NS_ERROR_CONNECTION_REFUSED" });
  });

  it("passes on a page that gave no response", async () => {
    expect(await openWithRetry(async () => null)).toEqual({ response: null });
  });
});

// ------------------------------------- a request reported before its sender

interface ScriptedRequest {
  url(): string;
  isNavigationRequest(): boolean;
  frame(): object;
  redirectedFrom(): null;
  failure(): null;
  response(): Promise<ScriptedResponse>;
}
interface ScriptedResponse {
  url(): string;
  status(): number;
  headers(): Record<string, string>;
  request(): ScriptedRequest;
}
interface Question {
  answer: (response: ScriptedResponse | null) => void;
  refuse: (error: Error) => void;
  untilLoad: boolean;
}

/**
 * A tab whose reports the test sends in the order it chooses. It answers `waitForNavigation` as Playwright 1.60
 * does. The question is about the next document the tab shows. The answer is the response that document was made
 * from, or null when the tab has asked for another page since (Playwright then no longer holds the document's
 * request) or when only the address changed. It comes when the document is shown (`waitUntil: "commit"`), or at
 * the next load after that.
 */
function scriptedTab() {
  const reports = new EventEmitter();
  const frame = {};
  let shows = { url: "about:blank", title: "" };
  /** The page the tab last asked for. */
  let pending: ScriptedRequest | undefined;
  let open: Question[] = [];
  let untilLoad: Array<() => void> = [];
  let opening: (response: ScriptedResponse) => void = () => undefined;
  let wanted: () => void = () => undefined;
  const make = (url: string, navigation: boolean): ScriptedRequest => {
    const response: ScriptedResponse = { url: () => url, status: () => 200, headers: () => ({}), request: () => request };
    const request: ScriptedRequest = { url: () => url, isNavigationRequest: () => navigation, frame: () => frame, redirectedFrom: () => null, failure: () => null, response: async () => response };
    return request;
  };
  /**
   * The questions open now are about what the tab shows next; one asked while that is reported is about the time
   * after. Returns what gives them their answer: Playwright looks the response up after the document is reported.
   */
  const reportDocument = (response: ScriptedResponse | null): (() => void) => {
    const about = open;
    open = [];
    reports.emit("framenavigated", frame);
    return () => {
      for (const question of about) {
        if (question.untilLoad) untilLoad.push(() => question.answer(response));
        else question.answer(response);
      }
    };
  };
  const page = {
    on: (name: string, listener: (...args: unknown[]) => void) => reports.on(name, listener),
    mainFrame: () => frame,
    url: () => shows.url,
    isClosed: () => false,
    context: () => ({ browser: () => null }),
    goto: () => new Promise<ScriptedResponse>((done) => ((opening = done), wanted())),
    waitForNavigation: (options?: { waitUntil?: string }) => new Promise<ScriptedResponse | null>((answer, refuse) => open.push({ answer, refuse, untilLoad: options?.waitUntil !== "commit" })),
    evaluate: async () => JSON.stringify({ ...shows, text: `The text of ${shows.title}.`, textCut: false, links: [], linksCut: false }),
  };
  return {
    page: page as unknown as Page,
    /** Resolves when the driver next asks the tab to open a page. */
    opens: () => new Promise<void>((done) => (wanted = done)),
    /** How many `waitForNavigation` questions have no answer yet. */
    questions: () => open.length + untilLoad.length,
    /** The tab asks for something: a page when `navigation` is true. */
    asks(url: string, navigation = true) {
      const request = make(url, navigation);
      if (navigation) pending = request;
      reports.emit("request", request);
      return request;
    },
    /** The tab shows the document that answers `request`. */
    async showsDocument(request: ScriptedRequest, title: string) {
      (await this.showsDocumentUnnamed(request, title))();
    },
    /** The same, but the question about this document is answered only when the test calls what this returns. */
    async showsDocumentUnnamed(request: ScriptedRequest, title: string) {
      shows = { url: request.url(), title };
      return reportDocument(request === pending ? await request.response() : null);
    },
    /** The page the tab asked for does not come: the open questions fail, and no document is reported. */
    failsToShow() {
      for (const question of open.splice(0)) question.refuse(new Error("the navigation failed"));
    },
    /** The address changes inside the document the tab shows. */
    movesInside(url: string) {
      shows = { ...shows, url };
      reportDocument(null)();
    },
    /** The document the tab shows has loaded. */
    loads() {
      for (const answer of untilLoad.splice(0)) answer();
      reports.emit("load");
    },
    /** The page the driver asked for has loaded, as far as `goto` is concerned. */
    async opened(request: ScriptedRequest) {
      opening(await request.response());
    },
  };
}

describe("a page that sends the tab on, when the browser reports the request first", () => {
  const drive = (tab: ReturnType<typeof scriptedTab>) =>
    drivePage(tab.page, { gatewayUrl: "", quiet: async () => undefined, granted: () => true, loopbackCanaryUrl: "", headed: false }, { browser: "camoufox", close: async () => "ended" });

  // The driver's clock is the test's: its waits pass when the test says so, and no faster or slower on a busy machine.
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("is read when the page the tab was sent to has loaded, not when the page that sent it has", async () => {
    const tab = scriptedTab();
    const driver = drive(tab);
    const asked = tab.opens();
    let done = false;
    const reading = driver.read("http://a.test/sender").finally(() => (done = true));
    await asked;
    // The order Camoufox gave on a busy machine: the request that takes the tab away, and only then the document
    // and the load of the page that made it.
    const sender = tab.asks("http://a.test/sender");
    const next = tab.asks("http://a.test/next");
    await tab.showsDocument(sender, "Sender");
    tab.loads();
    await tab.opened(sender);
    // The tab shows the next page, which has not loaded: its last script is still to come.
    await tab.showsDocument(next, "Next");
    // Ten of the driver's looks at the tab. A read that took the sender's load for this page's has answered by now.
    await vi.advanceTimersByTimeAsync(500);
    expect(done, "the read answered before the page the tab was sent to had loaded").toBe(false);
    tab.asks("http://b.test/from-the-last-script", false);
    tab.loads();
    await vi.advanceTimersByTimeAsync(100);
    const capture = await reading;
    expect(capture).toMatchObject({ url: "http://a.test/next", status: 200, title: "Next", text: "The text of Next." });
    expect(capture.failure).toBeUndefined();
    expect(capture.requests).toEqual(["http://a.test/sender", "http://a.test/next", "http://b.test/from-the-last-script"]);
  });

  it("keeps one question open, however often the tab shows something new without a load", async () => {
    const tab = scriptedTab();
    const driver = drive(tab);
    expect(tab.questions()).toBe(1);
    let asked = tab.opens();
    const reading = driver.read("http://a.test/sender");
    await asked;
    const sender = tab.asks("http://a.test/sender");
    await tab.showsDocument(sender, "Sender");
    tab.loads();
    // The page sends the tab on, and on, and no page it is sent to finishes loading.
    let last = sender;
    for (let round = 1; round <= 20; round++) {
      last = tab.asks(`http://a.test/next-${round}`);
      await tab.showsDocument(last, `Next ${round}`);
      tab.movesInside(`http://a.test/next-${round}#part`);
      expect(tab.questions(), `after document ${round}`).toBe(1);
    }
    await tab.opened(sender);
    // The read gives up at its limit, ten seconds after it began to wait.
    await vi.advanceTimersByTimeAsync(10_100);
    const stuck = await reading;
    expect(stuck).toMatchObject({ url: last.url(), status: null, failure: "the page sent the tab to another address, and that address had not loaded" });
    expect(tab.questions()).toBe(1);

    // The next read, in the same tab, is an ordinary one.
    asked = tab.opens();
    const next = driver.read("http://a.test/tides");
    await asked;
    const tides = tab.asks("http://a.test/tides");
    await tab.showsDocument(tides, "Tides");
    tab.loads();
    await tab.opened(tides);
    await vi.advanceTimersByTimeAsync(100);
    expect(await next).toMatchObject({ url: "http://a.test/tides", status: 200, title: "Tides" });
    expect(tab.questions()).toBe(1);
  });

  it("counts a load from when the document was shown, though its request is named after the load", async () => {
    const tab = scriptedTab();
    const driver = drive(tab);
    const asked = tab.opens();
    const reading = driver.read("http://a.test/sender");
    await asked;
    const sender = tab.asks("http://a.test/sender");
    await tab.showsDocument(sender, "Sender");
    tab.loads();
    const next = tab.asks("http://a.test/next");
    // The next page is shown and loads before Playwright has said which request it answers.
    const name = await tab.showsDocumentUnnamed(next, "Next");
    tab.loads();
    name();
    await tab.opened(sender);
    // Past the read's limit: a load counted from when the request was named never comes, and the read gives up.
    await vi.advanceTimersByTimeAsync(10_100);
    const capture = await reading;
    expect(capture.failure).toBeUndefined();
    expect(capture).toMatchObject({ url: "http://a.test/next", status: 200, title: "Next" });
  });

  it("asks again after a page the tab was sent to did not come", async () => {
    const tab = scriptedTab();
    const driver = drive(tab);
    const asked = tab.opens();
    const reading = driver.read("http://a.test/sender");
    await asked;
    const sender = tab.asks("http://a.test/sender");
    await tab.showsDocument(sender, "Sender");
    tab.loads();
    // The page sends the tab to an address that fails, and then to one that loads.
    tab.asks("http://a.test/gone");
    tab.failsToShow();
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.questions()).toBe(1);
    const next = tab.asks("http://a.test/next");
    await tab.showsDocument(next, "Next");
    tab.loads();
    await tab.opened(sender);
    await vi.advanceTimersByTimeAsync(10_100);
    const capture = await reading;
    expect(capture.failure).toBeUndefined();
    expect(capture).toMatchObject({ url: "http://a.test/next", status: 200, title: "Next" });
  });
});

// ------------------- a page shown before its own request is reported

/**
 * Holds back what Camoufox reports about the requests for the tab's own documents, and passes everything else on, so
 * a document is shown and loads before Playwright hears of the request for it. The browser can give that order by
 * itself; here it always does. What is held is given in the order it came, one request at a time: a redirect is two.
 */
function holdDocumentReports(page: Page) {
  interface Session {
    emit(name: string, event: { requestId?: string; navigationId?: string; frameId?: string }): boolean;
  }
  const tab = (page as unknown as { _connection: { toImpl(page: Page): { mainFrame(): { _id: string }; delegate: { _session: Session } } } })._connection.toImpl(page);
  const session = tab.delegate._session;
  const pass = session.emit.bind(session);
  const held = new Map<string, { free: boolean; reports: Array<() => void> }>();
  let documentsLeft = Infinity;
  let failing = false;
  session.emit = (name, event) => {
    if (name === "Page.navigationCommitted" && event.frameId === tab.mainFrame()._id && --documentsLeft < 0) return true;
    if (!name.startsWith("Network.") || event.requestId === undefined) return pass(name, event);
    if (name === "Network.requestWillBeSent" && event.navigationId !== undefined && event.frameId === tab.mainFrame()._id) held.set(event.requestId, { free: false, reports: [] });
    const own = held.get(event.requestId);
    if (own === undefined || own.free) return pass(name, event);
    own.reports.push(() => {
      if (failing && name === "Network.requestFinished") pass("Network.requestFailed", { requestId: event.requestId, errorCode: "NS_ERROR_NET_PARTIAL_TRANSFER" } as { requestId?: string });
      else pass(name, event);
    });
    return true;
  };
  return {
    /** How many requests for a document are held. */
    count: () => [...held.values()].filter((one) => !one.free).length,
    /** Reports those held from place `from` up to `to`, all of them when not said, and what is still to come of these. */
    release(from = 0, to = Infinity) {
      for (const one of [...held.values()].filter((each) => !each.free).slice(from, to)) {
        one.free = true;
        for (const report of one.reports.splice(0)) report();
      }
    },
    /** From now on Playwright is told of the next `count` documents the tab shows, and of none after them. */
    holdDocuments: (count = 0) => void (documentsLeft = count),
    /** What is released from now on says that the request broke off after its answer began. */
    failRequests: () => void (failing = true),
  };
}

describe.runIf(process.env.NAVVI_TEST_PROVIDER === undefined && defaultBrowser(process.env) === "camoufox")("a page Camoufox shows before it reports the page's own request", () => {
  let server: Site;
  let gateway: Gateway;
  let launched: LaunchedBrowser;
  /** How often each address was asked for. Each test asks for addresses of its own, because they run at the same time. */
  const asked: Record<string, number> = {};

  const text = (title: string, more = "") => `<!doctype html><title>${title}</title><p>The text of ${title}.</p>${more}`;

  beforeAll(async () => {
    server = await listen((req, res) => {
      const url = req.url ?? "";
      const time = (asked[`${req.method} ${url}`] = (asked[`${req.method} ${url}`] ?? 0) + 1);
      const send = (status: number, body: string, robots?: string, location?: string) =>
        void res.writeHead(status, { "content-type": "text/html", "cache-control": "no-store", ...(robots === undefined ? {} : { "x-robots-tag": robots }), ...(location === undefined ? {} : { location }) }).end(body);
      switch (url.split("?")[0]) {
        case "/plain":
          return send(200, text("Plain"), "noarchive");
        case "/broken":
          return send(500, text("Broken"));
        case "/drops":
          return void res.destroy();
        case "/hop":
          return send(302, "", undefined, "/plain");
        case "/hop-to-itself":
          return time === 1 ? send(302, "", undefined, url) : send(200, text("After the hop"));
        case "/hop-to-a-hop":
          // Both answers are redirects by their status; the second names no address, so the browser shows it.
          return time === 1 ? send(302, "", "redirect", url) : send(302, text("Stays"));
        case "/twice":
          return send(200, text("Twice"), time === 1 ? "first" : undefined);
        case "/reloads":
          // Loads itself again at once; the second answer is another one.
          return send(200, text("Reloads", time === 1 ? "<script>location.reload()</script>" : ""), time === 1 ? "first" : undefined);
        case "/reloads-broken":
          return time === 1 ? send(200, text("Reloads", "<script>location.reload()</script>")) : send(503, text("Busy"));
        case "/reloads-loaded":
          // Loads itself again as soon as it has loaded.
          return send(200, text("Reloads loaded", time === 1 ? "<script>addEventListener('load', () => setTimeout(() => location.reload(), 0))</script>" : ""), time === 1 ? undefined : "second");
        case "/reloads-loaded-broken":
          return time === 1 ? send(200, text("Well", "<script>addEventListener('load', () => setTimeout(() => location.reload(), 0))</script>")) : send(503, text("Busy"));
        case "/moves-on-late":
          // After the text was taken, like "/reloads-late".
          return send(200, text("Moves on", "<script>addEventListener('load', () => setTimeout(() => { location.href = '/broken'; }, 3500))</script>"));
        case "/renames":
          return send(200, text("Renames", "<script>history.replaceState({}, '', location.href)</script>"), "noarchive");
        case "/reloads-late":
          // After the text was taken, which is at most three seconds after the load, and before the read stops waiting.
          return send(200, text("Reloads late", time === 1 ? "<script>addEventListener('load', () => setTimeout(() => location.reload(), 3500))</script>" : ""), time === 1 ? undefined : "second");
        case "/sends-on":
          return send(200, text("Sends on", '<script>location.href = "/plain"</script>'));
        case "/asks-itself":
          return send(200, text("Asks itself", "<script>fetch(location.href)</script>"));
        case "/frames-itself":
          // A form opens the page's own address in a frame.
          if (req.method === "POST") return send(200, text("In the frame"));
          return send(200, text("Frames itself", `<iframe name="part"></iframe><form id="go" method="post" target="part"></form><script>document.getElementById("go").submit()</script>`));
        default:
          return send(404, text("Not found"));
      }
    });
    gateway = await startGateway(parseGrant([server.origin], ["127.0.0.1"]));
    launched = await launch({ browser: "camoufox", headed: false, proxyUrl: gateway.url, proxyOnly: true });
  }, 120_000);

  afterAll(async () => {
    await launched?.close();
    await gateway?.close();
    await server?.close();
  });

  /** A tab of its own. `opened` is called each time Playwright has answered `goto`, and `taken` each time the page's text was taken. */
  async function tab(opened: (reports: ReturnType<typeof holdDocumentReports>) => void, taken: (reports: ReturnType<typeof holdDocumentReports>) => void = () => undefined) {
    const page = await launched.context.newPage();
    await page.goto(CANARY_URL);
    const reports = holdDocumentReports(page);
    const answers: unknown[] = [];
    const goto = page.goto.bind(page);
    page.goto = async (...args) => {
      const response = await goto(...args);
      answers.push(response);
      opened(reports);
      return response;
    };
    const evaluate = page.evaluate.bind(page) as (script: string) => Promise<unknown>;
    page.evaluate = (async (script: string) => {
      const answer = await evaluate(script);
      taken(reports);
      return answer;
    }) as typeof page.evaluate;
    const driver = drivePage(page, { gatewayUrl: gateway.url, quiet: gateway.quiet, granted: () => true, loopbackCanaryUrl: "", headed: false }, { browser: "camoufox", close: async () => "ended" });
    const navigator = new Navigator({ grant: parseGrant([server.origin], ["127.0.0.1"]), start: async () => fakeSession(driver) });
    return {
      page,
      reports,
      navigator,
      async read(path: string): Promise<NavigateResult> {
        const before = answers.length;
        const result = await navigator.navigate({ operation: "read", url: `${server.origin}${path}` });
        // Without this the order was not the one the test is about.
        expect(answers.slice(before), "Playwright knew the page's request, so the order was not forced").toEqual([null]);
        return result;
      },
    };
  }
  const expectUnknown = (result: NavigateResult, title: string) => {
    expect(result, JSON.stringify(result)).toMatchObject({ outcome: "partial", reason: "the browser did not report the page's status", title, page: { robotsHeader: "unknown" } });
    expect(result.status).toBeUndefined();
  };

  it.concurrent("has the status and the robots header of that page", async () => {
    const { read } = await tab((reports) => reports.release());
    const page = await read("/plain?late");
    expect(page, JSON.stringify(page)).toMatchObject({ outcome: "complete", status: 200, title: "Plain", page: { robotsHeader: "noarchive" } });
    const broken = await read("/broken");
    expect(broken, JSON.stringify(broken)).toMatchObject({ outcome: "blocked", status: 500 });
  });

  it.concurrent("has the status of that page when the request is reported a second after the text was taken", async () => {
    const { read } = await tab(() => undefined, (reports) => void setTimeout(() => reports.release(), 1_000));
    const page = await read("/plain?later");
    expect(page, JSON.stringify(page)).toMatchObject({ outcome: "complete", status: 200, page: { robotsHeader: "noarchive" } });
  });

  it.concurrent("has no status when the request is never reported", async () => {
    const { read, reports } = await tab(() => undefined);
    expectUnknown(await read("/plain?never"), "Plain");
    expect(reports.count()).toBe(1);
  });

  it.concurrent("has the status of the page at the end of a redirect", async () => {
    const { read } = await tab((reports) => reports.release());
    const page = await read("/hop?whole");
    expect(page, JSON.stringify(page)).toMatchObject({ outcome: "complete", status: 200, url: `${server.origin}/plain`, page: { robotsHeader: "noarchive" } });
  });

  it.concurrent("does not take a redirect's answer when that is all that is reported", async () => {
    const { read } = await tab((reports) => reports.release(0, 1));
    expectUnknown(await read("/hop?first"), "Plain");
  });

  it.concurrent("does not take a redirect's answer when the redirect has the page's own address", async () => {
    const { read } = await tab((reports) => reports.release(0, 1));
    expectUnknown(await read("/hop-to-itself"), "After the hop");
  });

  it.concurrent("does not take a redirect's answer when the page was answered with the same status", async () => {
    const { read } = await tab((reports) => reports.release(0, 1));
    expectUnknown(await read("/hop-to-a-hop"), "Stays");
  });

  it.concurrent("has the status of a page that sets its own address again as it loads", async () => {
    const { read } = await tab((reports) => reports.release());
    const page = await read("/renames");
    expect(page, JSON.stringify(page)).toMatchObject({ outcome: "complete", status: 200, page: { robotsHeader: "noarchive" } });
  });

  it.concurrent("takes no answer from a reload whose document is not reported yet", async () => {
    // The next document's request is reported, answered and finished while the first document is, as far as is known, still shown.
    const { read, reports } = await tab(() => undefined);
    reports.holdDocuments(1);
    const passing = setInterval(() => reports.release(1), 5);
    try {
      expectUnknown(await read("/reloads-loaded"), "Reloads loaded");
    } finally {
      clearInterval(passing);
    }
    expect(asked["GET /reloads-loaded"]).toBe(2);
  });

  it.concurrent("does not call a failing page complete for the document still reported as shown", async () => {
    // The text is the failing page's, and Playwright has heard neither of that page nor of its request.
    const { read, reports } = await tab(() => undefined, (held) => held.release(0, 1));
    reports.holdDocuments(1);
    expectUnknown(await read("/reloads-loaded-broken"), "Busy");
  });

  it.concurrent("does not join a page's text to the document still reported as shown, also when both have the same status", async () => {
    const { read, reports } = await tab(() => undefined, (held) => held.release(0, 1));
    reports.holdDocuments(1);
    expectUnknown(await read("/reloads-loaded?same"), "Reloads loaded");
    expect(asked["GET /reloads-loaded?same"]).toBe(2);
  });

  it.concurrent("is not complete when the tab shows another page by the time the request is reported", async () => {
    const { page, read, reports } = await tab(() => undefined);
    page.on("framenavigated", () => {
      if (page.url().endsWith("/broken")) reports.release(0, 1);
    });
    expectUnknown(await read("/moves-on-late"), "Moves on");
    expect(page.url()).toBe(`${server.origin}/broken`);
  });

  it.concurrent("takes no answer from the read before", async () => {
    let reads = 0;
    const { read, reports } = await tab((held) => {
      if (++reads === 2) held.release(0, 1);
    });
    expectUnknown(await read("/twice"), "Twice");
    expectUnknown(await read("/twice"), "Twice");
    expect(reports.count()).toBe(1);
  });

  it.concurrent("takes no answer from the document before, when a page loads itself again", async () => {
    const { read } = await tab((reports) => reports.release(0, 1));
    expectUnknown(await read("/reloads"), "Reloads");
  });

  it.concurrent("does not call a failing page complete for the answer of the document before it", async () => {
    const { read } = await tab((reports) => reports.release(0, 1));
    expectUnknown(await read("/reloads-broken"), "Busy");
  });

  it.concurrent("takes no answer from the page the tab went on to after the text was taken", async () => {
    // The page's own request is never reported. The next one is, and that its document is shown is not.
    const { read, reports } = await tab((held) => held.holdDocuments());
    const passing = setInterval(() => reports.release(1), 5);
    try {
      expectUnknown(await read("/reloads-late"), "Reloads late");
    } finally {
      clearInterval(passing);
    }
    expect(asked["GET /reloads-late"]).toBe(2);
  });

  it.concurrent("is not complete when the page sends the tab to another address", async () => {
    const all = await tab((reports) => reports.release());
    const page = await all.read("/sends-on?all");
    expect(page, JSON.stringify(page)).toMatchObject({ outcome: "blocked", url: `${server.origin}/plain`, reason: expect.stringContaining("that address had not loaded") });
  });

  it.concurrent("has no status when only the page that sent the tab on is reported", async () => {
    const { read } = await tab((reports) => reports.release(0, 1));
    expectUnknown(await read("/sends-on?first"), "Plain");
  });

  it.concurrent("has no status when the page's request broke off after its answer began", async () => {
    const { read } = await tab((reports) => {
      reports.failRequests();
      reports.release();
    });
    expectUnknown(await read("/plain?broke-off"), "Plain");
  });

  it.concurrent("is blocked when the site drops the page's request", async () => {
    // Here Playwright does not answer `goto` with nothing: it fails, while the request is still held.
    const { navigator, reports } = await tab(() => undefined);
    const page = await navigator.navigate({ operation: "read", url: `${server.origin}/drops` });
    expect(reports.count()).toBe(1);
    expect(page, JSON.stringify(page)).toMatchObject({ outcome: "blocked", reason: expect.stringContaining("the page did not load") });
    expect(page.status).toBeUndefined();
  });

  it.concurrent("takes no answer from a script's request for the same address", async () => {
    const { read } = await tab(() => undefined);
    expectUnknown(await read("/asks-itself"), "Asks itself");
    expect(asked["GET /asks-itself"]).toBe(2);
  });

  it.concurrent("takes no answer from a frame's request for the same address", async () => {
    const { read } = await tab(() => undefined);
    expectUnknown(await read("/frames-itself"), "Frames itself");
    expect(asked["POST /frames-itself"]).toBe(1);
  });

  it.concurrent("does not wait for a request when only the address changed inside the page", async () => {
    let started = 0;
    const { read } = await tab((reports) => {
      started = Date.now();
      reports.release();
    });
    await read("/plain?part");
    expectUnknown(await read("/plain?part#part"), "Plain");
    // Three seconds at most for the browser to go quiet, and not the five the wait for a request takes.
    expect(Date.now() - started).toBeLessThan(4_500);
  });
});

// ------------------------------------------------------------ the command

describe("navvi mcp, before anything starts", () => {
  it.each([
    ["no origin at all", ["mcp"], /at least one --allow-origin/],
    ["a pattern", ["mcp", "--allow-origin", "https://*.example.com"], /exact origins/],
    ["a path", ["mcp", "--allow-origin", "https://example.com/docs"], /path/],
    ["a local origin nobody named", ["mcp", "--allow-origin", "http://127.0.0.1:9"], /--allow-private-host 127\.0\.0\.1/],
    ["a flag of the crawl", ["mcp", "--allow-origin", "https://example.com", "--allow-domain", "example.com"], /navvi mcp does not take --allow-domain/],
    ["a bare address", ["mcp", "https://example.com"], /origins are given with --allow-origin/],
  ])("refuses %s with exit 2 and writes nothing to stdout", async (_what, argv, message) => {
    const result = await cli(argv);
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(message);
    expect(result.stdout).toBe("");
  });

  it("prints the usage for --help and starts nothing", async () => {
    const result = await cli(["mcp", "--help"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("navvi mcp --provider local-process --allow-origin <origin>");
    expect(result.stderr).toBe("");
  });
});

// ------------------------------------------------- a real client and browser

/** The provider the client tests name: the built-in one, or the fixture when `NAVVI_TEST_PROVIDER` says so. */
const attached = process.env.NAVVI_TEST_PROVIDER === TEST_REMOTE;
const provider = attached ? `${TEST_REMOTE}:fixture` : "local-process";

describe(`navvi mcp, through an MCP client (${provider})`, () => {
  // A browser the server attaches to is Chromium: Camoufox has no DevTools endpoint.
  const browser = attached ? "chromium" : defaultBrowser(process.env);
  // agent-browser drives the Chromium the server starts; Playwright drives Camoufox and a Chromium the server attaches to.
  const driver = browser === "chromium" && !attached ? "agent-browser" : "playwright";
  let client: Client;
  let dead: string;
  let remote: RemoteChromium | undefined;
  let stderr = "";
  /** How often a page whose outcome once depended on timing is read. */
  const REPEATS = 5;
  /** What a read says of a page whose service worker was refused a request while the page loaded. */
  const WORKER_OUTCOME: Record<typeof browser, NavigateResult["outcome"]> = { chromium: "complete", camoufox: "complete" };

  const navigate = async (args: Record<string, string>): Promise<NavigateResult> => {
    const result = await client.callTool({ name: "navigate", arguments: args });
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    const structured = result.structuredContent as unknown as NavigateResult;
    // The text block and the structured result are one answer.
    expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text)).toEqual(structured);
    return structured;
  };
  const read = (url: string) => navigate({ operation: "read", url });

  beforeAll(async () => {
    outsider = await listen((_req, res) => res.end("outside"));
    neighbour = await listen((_req, res) => res.writeHead(200, { "content-type": "image/gif" }).end());
    site = await listen(pagesAboutThemselves(() => neighbour, pages));
    dead = await deadOrigin();
    if (attached) {
      remote = await startRemoteChromium();
      const server = await connectTestRemote({ endpoint: remote.endpoint, origins: [site.origin, dead, neighbour.origin], provider });
      client = server.client;
      return;
    }
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", resolve(REPO, "bin/cli.ts"), "mcp", "--provider", provider, "--allow-origin", site.origin, "--allow-origin", dead, "--allow-origin", neighbour.origin, "--allow-private-host", "127.0.0.1"],
      cwd: REPO,
      // Settings that would send loopback requests around a proxy; the server must not let them reach the browser.
      env: { ...(process.env as Record<string, string>), NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost", AGENT_BROWSER_PROXY_BYPASS: "127.0.0.1,localhost" },
      stderr: "pipe",
    });
    transport.stderr?.on("data", (chunk) => (stderr += chunk));
    client = new Client({ name: "navvi-test", version: "0" });
    await client.connect(transport);
  }, 120_000);

  afterAll(async () => {
    await client?.close();
    await remote?.stop();
    await site?.close();
    await neighbour?.close();
    await outsider?.close();
  });

  it("lists exactly one tool, with no input that could carry code", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(["navigate"]);
    const schema = tools[0]!.inputSchema as { properties: Record<string, { enum?: string[]; maxLength?: number }>; required?: string[] };
    expect(Object.keys(schema.properties).sort()).toEqual(["operation", "ref", "url"]);
    expect(schema.properties.operation!.enum).toEqual(["read", "follow", "close"]);
    expect(schema.required).toEqual(["operation"]);
    expect((schema as { additionalProperties?: unknown }).additionalProperties).toBe(false);
    expect(tools[0]!.description).toContain(site.origin);
  });

  it("reads a page: title, visible text and links with refs", async () => {
    const page = await read(`${site.origin}/`);
    expect(page, stderr).toMatchObject({ outcome: "complete", source: `${site.origin}/`, status: 200, title: "Harbour Notes", browser, driver });
    expect(page.text).toContain("The ferry leaves at seven.");
    expect(page.text).not.toContain("words nobody can see");
    expect(page.links).toEqual([
      { ref: expect.stringMatching(/^p\d+-l1$/), text: "Tide table", url: `${site.origin}/tides`, granted: true },
      { ref: expect.stringMatching(/^p\d+-l2$/), text: "Elsewhere", url: `${outsider.origin}/elsewhere`, granted: false },
      { ref: expect.stringMatching(/^p\d+-l3$/), text: "Leaves", url: `${site.origin}/leaves`, granted: true },
    ]);
  });

  it("follows a link by its ref, and refuses a ref from an older page", async () => {
    const page = await read(`${site.origin}/`);
    const tides = page.links!.find((link) => link.text === "Tide table")!;
    const followed = await navigate({ operation: "follow", ref: tides.ref });
    expect(followed).toMatchObject({ outcome: "complete", source: `${site.origin}/tides`, title: "Tide table" });
    expect(followed.text).toContain("High water at noon.");
    expect(await navigate({ operation: "follow", ref: tides.ref })).toMatchObject({ outcome: "denied", reason: expect.stringContaining("not a link of the page last read") });
  });

  it("resolves a relative link against the page's base", async () => {
    const page = await read(`${site.origin}/based`);
    expect(page.links).toEqual([{ ref: expect.any(String), text: "Relative to the base", url: `${site.origin}/deep/page`, granted: true }]);
  });

  it("is refused an origin that was not granted: by address, by link and by redirect", async () => {
    const direct = await read(`${outsider.origin}/elsewhere`);
    expect(direct).toMatchObject({ outcome: "denied", source: `${outsider.origin}/elsewhere`, granted: [site.origin, dead, neighbour.origin] });
    expect(direct.text).toBeUndefined();

    const page = await read(`${site.origin}/`);
    const byLink = await navigate({ operation: "follow", ref: page.links!.find((link) => link.text === "Elsewhere")!.ref });
    expect(byLink).toMatchObject({ outcome: "denied", source: `${outsider.origin}/elsewhere` });

    const again = await read(`${site.origin}/`);
    const byRedirect = await navigate({ operation: "follow", ref: again.links!.find((link) => link.text === "Leaves")!.ref });
    expect(byRedirect).toMatchObject({ outcome: "denied", source: `${site.origin}/leaves`, reason: expect.stringContaining(outsider.origin) });
    expect(byRedirect.text).toBeUndefined();

    expect(await read("file:///etc/passwd")).toMatchObject({ outcome: "denied" });
    await settle(500);
    expect(outsider.seen).toEqual([]);
  });

  it("follows a redirect that stays inside the grant", async () => {
    expect(await read(`${site.origin}/hops`)).toMatchObject({ outcome: "complete", source: `${site.origin}/hops`, url: `${site.origin}/tides`, title: "Tide table" });
  });

  it("reports a page whose parts were refused as partial, and none of them reaches the other origin", async () => {
    const page = await read(`${site.origin}/embeds`);
    expect(page).toMatchObject({ outcome: "partial", title: "Borrowed parts", refused: [outsider.origin] });
    expect(page.reason).toContain("outside the grant");
    expect(page.text).toContain("This page asks another origin for things.");
    await settle(1_000);
    expect(outsider.seen).toEqual([]);
  });

  it("never calls an empty page complete", async () => {
    for (const path of ["/empty", "/unseen", "/hidden-part", "/hidden-body"]) {
      const page = await read(`${site.origin}${path}`);
      expect(page, path).toMatchObject({ outcome: "partial", text: "", reason: expect.stringContaining("no visible text") });
    }
    // A link nobody can see is not a link of the page.
    expect((await read(`${site.origin}/hidden-body`)).links).toEqual([]);
  });

  it("lists links in the order the page has them, every time", async () => {
    const expected = Array.from({ length: 12 }, (_, i) => ({ text: `Chapter ${i + 1}`, url: `${site.origin}/chapter/${i + 1}` }));
    for (let round = 0; round < 3; round++) {
      const page = await read(`${site.origin}/chapters`);
      expect(page.outcome).toBe("complete");
      expect(page.links!.map(({ text, url }) => ({ text, url }))).toEqual(expected);
      expect(page.links!.map((link) => link.ref.split("-")[1])).toEqual(expected.map((_, i) => `l${i + 1}`));
    }
  });

  it("reports a cut capture as partial", async () => {
    const page = await read(`${site.origin}/long`);
    expect(page).toMatchObject({ outcome: "partial", reason: expect.stringContaining("cut") });
    expect(page.text!.length).toBe(20_000);

    const label = await read(`${site.origin}/label`);
    expect(label).toMatchObject({ outcome: "partial", reason: "a link's text was cut at 200 characters" });
    expect(label.links!.map((link) => link.text)).toEqual(["n".repeat(200), "Short"]);

    // A cut that falls on a space is still a cut.
    const boundary = await read(`${site.origin}/boundary`);
    expect(boundary).toMatchObject({ outcome: "partial", reason: "the text was cut at 20000 characters", text: "x".repeat(20_000) });
    const boundaryLabel = await read(`${site.origin}/boundary-label`);
    expect(boundaryLabel).toMatchObject({ outcome: "partial", reason: "a link's text was cut at 200 characters" });
    expect(boundaryLabel.links![0]!.text).toBe("n".repeat(200));

    // Exactly at the limits, nothing was cut.
    const exact = await read(`${site.origin}/exact`);
    expect(exact.reason).toBeUndefined();
    expect(exact).toMatchObject({ outcome: "complete" });
    expect(exact.text).toHaveLength(20_000);
    expect(exact.links![0]!.text).toBe("n".repeat(200));

    const many = await read(`${site.origin}/many`);
    expect(many).toMatchObject({ outcome: "partial", reason: "the links were cut at 200" });
    expect(many.links).toHaveLength(200);
    expect(many.links!.at(-1)).toMatchObject({ text: "n200", url: `${site.origin}/n/200` });
  });

  it("reports a failing page and an unreachable origin as blocked", async () => {
    expect(await read(`${site.origin}/broken`)).toMatchObject({ outcome: "blocked", source: `${site.origin}/broken`, status: 500 });
    const unreachable = await read(`${dead}/`);
    expect(unreachable).toMatchObject({ outcome: "blocked", source: `${dead}/` });
    expect(unreachable.text).toBeUndefined();
  });

  it("holds a service worker to the grant too", async () => {
    const page = await read(`${site.origin}/worker`);
    // The page itself asked for nothing outside the grant; its worker did, while the page was loading. Neither
    // browser reports the worker's request as the page's today: WORKER_OUTCOME says what each does.
    expect(page, JSON.stringify(page)).toMatchObject({ source: `${site.origin}/worker`, title: "Worker", outcome: WORKER_OUTCOME[browser] });
    expect(page.refused, JSON.stringify(page)).toEqual(WORKER_OUTCOME[browser] === "partial" ? [outsider.origin] : undefined);
    // The worker ran and reached its own origin after its other request was stopped.
    expect(site.seen).toContain("GET /worker-ran");
    await settle(500);
    expect(outsider.seen).toEqual([]);
  }, 60_000);

  /** What a server logs when the worker of `/shared-worker` has asked it in each of its four ways. */
  const SHARED_WORKER_ASKS = ["GET /shared-part.js", "GET /shared-fetch", "UPGRADE /shared-socket", "GET /shared-events"];

  it("holds a shared worker to the grant too, in each way a worker can ask", async () => {
    const page = await read(`${site.origin}/shared-worker`);
    expect(page).toMatchObject({ source: `${site.origin}/shared-worker`, title: "Shared worker" });
    // The worker ran to its end, and each way reached its own origin after the other origin was asked the same way.
    expect(site.seen).toEqual(expect.arrayContaining([...SHARED_WORKER_ASKS, "GET /shared-worker-ran"]));
    await settle(500);
    expect(outsider.seen).toEqual([]);
    expect(outsider.connections()).toBe(0);
  }, 60_000);

  // The control for the test above: what stops the worker is the grant, not the page or the browser.
  it("lets the same shared worker reach the other server when that one is granted", async () => {
    const other = await listen((_req, res) => res.end("other"));
    const home = await listen(madeUpPages(() => other, []));
    const own = attached ? await startRemoteChromium() : undefined;
    let second: Client | undefined;
    try {
      if (own !== undefined) {
        second = (await connectTestRemote({ endpoint: own.endpoint, origins: [home.origin, other.origin], provider })).client;
      } else {
        second = new Client({ name: "navvi-test-control", version: "0" });
        await second.connect(new StdioClientTransport({
          command: process.execPath,
          args: ["--import", "tsx", resolve(REPO, "bin/cli.ts"), "mcp", "--provider", provider, "--allow-origin", home.origin, "--allow-origin", other.origin, "--allow-private-host", "127.0.0.1"],
          cwd: REPO,
          env: process.env as Record<string, string>,
          stderr: "ignore",
        }));
      }
      await second.callTool({ name: "navigate", arguments: { operation: "read", url: `${home.origin}/shared-worker` } });
      await vi.waitFor(() => expect(home.seen).toContain("GET /shared-worker-ran"), { timeout: 10_000 });
      expect(other.seen).toEqual(expect.arrayContaining(SHARED_WORKER_ASKS));
      expect(other.connections()).toBeGreaterThan(0);
    } finally {
      await second?.close();
      await own?.stop();
      await home.close();
      await other.close();
    }
  }, 90_000);

  it("reports a refused WebSocket, when it is the only thing the page asked another origin for", async () => {
    const page = await read(`${site.origin}/sub-ws`);
    expect(page).toMatchObject({ outcome: "partial", title: "Socket", reason: expect.stringContaining("outside the grant") });
    expect(page.refused).toEqual([outsider.origin]);
    expect(page.text).toContain("This page opens a socket to another origin");
    await settle(500);
    expect(outsider.seen).toEqual([]);
  }, 60_000);

  it("gives a page that asks another origin for something the same outcome on every read", async () => {
    // From a new browser: in its first seconds Camoufox's bundled ad blocker used to hold a page's requests,
    // and a page was read before its request had been sent.
    await navigate({ operation: "close" });
    for (const path of ["/sub-fetch", "/sub-fetch-late"]) {
      for (let round = 1; round <= REPEATS; round++) {
        const page = await read(`${site.origin}${path}`);
        expect(page, `${path}, read ${round}`).toMatchObject({ outcome: "partial", refused: [outsider.origin], granted: [site.origin, dead, neighbour.origin] });
        expect(page.text, `${path}, read ${round}`).toContain("fetches from another origin");
      }
    }
    await settle(500);
    expect(outsider.seen).toEqual([]);
  }, 120_000);

  it("denies a page that sends the tab to another origin, naming that origin, on every read", async () => {
    // From a new browser, as above: the first seconds are when a refresh was read before it happened.
    await navigate({ operation: "close" });
    for (const path of ["/sub-meta", "/sub-location", "/sub-form"]) {
      for (let round = 1; round <= REPEATS; round++) {
        const started = Date.now();
        const page = await read(`${site.origin}${path}`);
        // A refused address is not waited for. The first read of the group starts the browser, so it is not timed.
        if (path !== "/sub-meta" || round > 1) expect(Date.now() - started, `${path}, read ${round}`).toBeLessThan(5_000);
        expect(page, `${path}, read ${round}`).toMatchObject({ outcome: "denied", source: `${site.origin}${path}`, reason: `the page redirected to ${outsider.origin}, which is not a granted origin`, granted: [site.origin, dead, neighbour.origin] });
        expect(page.text, `${path}, read ${round}`).toBeUndefined();
      }
    }
    await settle(500);
    expect(outsider.seen).toEqual([]);
  }, 300_000);

  it.runIf(driver === "playwright")("gives the status of the page at the end of a redirect, when a page sent the tab to the redirect", async () => {
    const moved = await read(`${site.origin}/sub-hops`);
    expect(moved).toMatchObject({ outcome: "complete", status: 200, source: `${site.origin}/sub-hops`, url: `${site.origin}/tides`, title: "Tide table" });
    expect(moved.text).toContain("High water at noon.");
    const failing = await read(`${site.origin}/sub-hops-broken`);
    expect(failing).toMatchObject({ outcome: "blocked", status: 500, source: `${site.origin}/sub-hops-broken`, url: `${site.origin}/broken` });
    expect(failing.text).toBeUndefined();
  }, 60_000);

  it.runIf(driver === "playwright")("reads the page a page sends the tab to once that page has loaded", async () => {
    // The page shows its text at once; its last script arrives two seconds later and asks another origin for something.
    // A read that took the text when the page had answered, and not when it had loaded, called the page complete.
    const page = await read(`${site.origin}/sub-slow`);
    expect(page).toMatchObject({ outcome: "partial", source: `${site.origin}/sub-slow`, url: `${site.origin}/slow`, title: "Slow page", refused: [outsider.origin] });
    expect(page.text).toContain("when its last script arrives");
    await settle(500);
    expect(outsider.seen).toEqual([]);
  }, 60_000);

  it.runIf(driver === "playwright")("waits for the page at the end of a form sent to the page's own address", async () => {
    // The first request of the navigation has the sender's address; the page that is read is the one the redirect ends at.
    const page = await read(`${site.origin}/sub-self`);
    expect(page).toMatchObject({ outcome: "partial", source: `${site.origin}/sub-self`, url: `${site.origin}/slow`, title: "Slow page", refused: [outsider.origin] });
    await settle(500);
    expect(outsider.seen).toEqual([]);
  }, 60_000);

  it.runIf(driver === "playwright")("reads a page the tab came back to, without a status", async () => {
    const page = await read(`${site.origin}/sub-back`);
    // Two documents were asked for at this address, so which answer the text belongs to is not known.
    expect(page).toMatchObject({ outcome: "partial", source: `${site.origin}/sub-back`, title: "There and back" });
    expect(page.status).toBeUndefined();
    expect(page.text).toContain("it comes back");
  }, 60_000);

  it.runIf(driver === "playwright")("gives up on a page the tab was sent to that does not load in ten seconds", async () => {
    const started = Date.now();
    const page = await read(`${site.origin}/sub-stuck`);
    expect(page).toMatchObject({ outcome: "blocked", source: `${site.origin}/sub-stuck`, reason: expect.stringContaining("had not loaded") });
    expect(page.text).toBeUndefined();
    const took = Date.now() - started;
    expect(took).toBeGreaterThan(9_000);
    expect(took).toBeLessThan(18_000);
  }, 60_000);

  it.runIf(driver === "playwright")("does not wait for a load when a redirect sends the tab out of the grant after a while", async () => {
    const started = Date.now();
    const page = await read(`${site.origin}/sub-late-leave`);
    expect(page).toMatchObject({ outcome: "denied", source: `${site.origin}/sub-late-leave`, reason: `the page redirected to ${outsider.origin}, which is not a granted origin` });
    expect(page.text).toBeUndefined();
    // Two seconds for the redirect to come, and no ten for a page that cannot load.
    expect(Date.now() - started).toBeLessThan(7_000);
    // A granted page that answers 403 is another matter: it is the page that was read, and it failed.
    const forbidden = await read(`${site.origin}/sub-forbidden`);
    expect(forbidden).toMatchObject({ outcome: "blocked", status: 403, source: `${site.origin}/sub-forbidden`, url: `${site.origin}/forbidden` });
    await settle(500);
    expect(outsider.seen).toEqual([]);
  }, 60_000);

  it.runIf(driver === "playwright")("gives the status of the last page when the tab is sent on twice", async () => {
    const moved = await read(`${site.origin}/sub-twice`);
    expect(moved).toMatchObject({ outcome: "complete", status: 200, source: `${site.origin}/sub-twice`, url: `${site.origin}/tides`, title: "Tide table" });
    const failing = await read(`${site.origin}/sub-twice-broken`);
    expect(failing).toMatchObject({ outcome: "blocked", status: 500, source: `${site.origin}/sub-twice-broken`, url: `${site.origin}/broken` });
    expect(failing.text).toBeUndefined();
  }, 60_000);

  it("reads the page a page sends the tab to inside the grant, and says when that page fails", async () => {
    const moved = await read(`${site.origin}/sub-inside`);
    expect(moved).toMatchObject({ source: `${site.origin}/sub-inside`, url: `${site.origin}/tides`, title: "Tide table" });
    expect(moved.text).toContain("High water at noon.");
    const failing = await read(`${site.origin}/sub-inside-broken`);
    expect(failing).toMatchObject({ source: `${site.origin}/sub-inside-broken`, url: `${site.origin}/broken` });
    if (driver === "playwright") {
      // Playwright says which response is the tab's, so the status is the one of the page the tab was sent to.
      expect(moved).toMatchObject({ outcome: "complete", status: 200 });
      expect(failing).toMatchObject({ outcome: "blocked", status: 500 });
      expect(failing.text).toBeUndefined();
    } else {
      // agent-browser does not say which frame a request belongs to, so the status of a page the tab was sent to is not known.
      for (const page of [moved, failing]) {
        expect(page).toMatchObject({ outcome: "partial", reason: "the browser did not report the page's status" });
        expect(page.status).toBeUndefined();
      }
    }
  }, 120_000);

  it("refuses input it does not know with an input error, and reads nothing", async () => {
    const before = site.seen.length;
    // The SDK answers an input error as a tool error that carries the code: the call returns, with `isError` set.
    const answer = async (args: Record<string, string>): Promise<{ failed: boolean; said: string }> => {
      const result = await client.callTool({ name: "navigate", arguments: args });
      return { failed: result.isError === true, said: (result.content as Array<{ text: string }>)[0]!.text };
    };
    const url = `${site.origin}/tides`;
    // An operation the tool does not have, and fields it does not have beside one it has.
    const cases: Array<[Record<string, string>, string]> = [
      [{ operation: "evaluate", url }, "operation"],
      [{ operation: "read", url, script: "document.title" }, "script"],
      [{ operation: "read", url, selector: "a[href]" }, "selector"],
      [{ operation: "follow", ref: "p1-l1", javascript: "1" }, "javascript"],
    ];
    for (const [args, field] of cases) {
      const { failed, said } = await answer(args);
      expect(failed, said).toBe(true);
      expect(said).toMatch(/^MCP error -32602: /);
      expect(said).toContain(field);
    }
    expect(site.seen.length).toBe(before);
    // The server still answers.
    expect(await read(url)).toMatchObject({ outcome: "complete", title: "Tide table" });
  });

  it("says what a page says about itself, on read and on follow, and requests nothing for it", async () => {
    const expected = {
      language: "en-GB",
      canonical: [`${neighbour.origin}/ferry`],
      robotsTag: ["noindex, follow"],
      robotsHeader: "noarchive",
      alternates: [{ language: "es", url: `${site.origin}/es/ferry` }, { language: "x-default", url: `${neighbour.origin}/ferry` }],
      // Rendered ones with text, levels 1 to 3, in document order.
      headings: [{ level: 1, text: "Ferry times" }, { level: 3, text: "Winter" }, { level: 2, text: "Summer" }],
      // Ferry times Winter Too deep Summer Two boats.
      words: 8,
    };
    const before = site.seen.length;
    const page = await read(`${site.origin}/about/full`);
    expect(page, stderr).toMatchObject({ outcome: "complete" });
    expect(page.page).toEqual(expected);
    await settle(500);
    expect(site.seen.slice(before).filter((line) => line !== "GET /favicon.ico")).toEqual(["GET /about/full"]);
    expect(neighbour.seen).toEqual([]);
    // The control: that server is reachable and counts, when a page does ask it for something.
    expect(await read(`${site.origin}/about/picture`)).toMatchObject({ outcome: "complete" });
    expect(neighbour.seen).toEqual(["GET /picture.png"]);

    const index = await read(`${site.origin}/`);
    const followed = await navigate({ operation: "follow", ref: index.links![0]!.ref });
    expect(followed.page).toEqual({ headings: [{ level: 1, text: "Tide table" }], words: 7 });
  }, 60_000);

  it("leaves out what a page does not state, and shows a duplicate or conflicting tag as it is", async () => {
    expect((await read(`${site.origin}/about/bare`)).page).toEqual({ words: 3 });
    expect((await read(`${site.origin}/about/empty-tags`)).page).toEqual({ words: 3 });
    expect((await read(`${site.origin}/about/twice`)).page).toEqual({
      canonical: [`${site.origin}/one`, `${site.origin}/two`, `${site.origin}/one`],
      robotsTag: ["index", "noindex"],
      robotsHeader: "noindex, otherbot: none",
      words: 3,
    });
    expect((await read(`${site.origin}/about/relative`)).page).toEqual({
      canonical: [`${site.origin}/deep/page?a=1&b=2`],
      alternates: [{ language: "es", url: `${site.origin}/es/page` }],
      words: 2,
    });
  }, 60_000);

  it("gives an address as the browser resolves it, spaces included", async () => {
    expect((await read(`${site.origin}/about/spaces`)).page).toEqual({ canonical: [`${site.origin}/two%20%20spaces`], words: 1 });
  }, 60_000);

  it("counts a heading or a body without a box of its own as rendered when its text is", async () => {
    expect((await read(`${site.origin}/about/boxless-heading`)).page).toEqual({ headings: [{ level: 1, text: "Shown without a box" }], words: 6 });
    const body = await read(`${site.origin}/about/boxless-body`);
    expect(body).toMatchObject({ outcome: "complete", page: { headings: [{ level: 1, text: "Boxless body" }], words: 4 } });
    expect(body.text).toContain("Two words");
  }, 60_000);

  it("caps the headings beside the list, and counts the words of the whole text", async () => {
    const many = await read(`${site.origin}/about/many`);
    expect(many).toMatchObject({ outcome: "complete", page: { words: 202, cut: ["the headings were cut at 100"] } });
    expect(many.page!.headings).toHaveLength(100);
    expect(many.page!.headings!.at(-1)).toEqual({ level: 2, text: "Part 100" });
    const hundred = await read(`${site.origin}/about/hundred`);
    expect(hundred.page!.headings).toHaveLength(100);
    expect(hundred.page!.cut).toBeUndefined();
    const long = await read(`${site.origin}/about/long-heading`);
    expect(long).toMatchObject({ outcome: "complete", page: { headings: [{ level: 1, text: "n".repeat(200) }], cut: ["a heading's text was cut at 200 characters"] } });
    const text = await read(`${site.origin}/about/long-text`);
    expect(text).toMatchObject({ outcome: "partial", reason: "the text was cut at 20000 characters", page: { words: 6_000 } });
    expect(text.page!.cut).toBeUndefined();
  }, 60_000);

  it("checks each field when a page's own script answers for it", async () => {
    const redefined = await read(`${site.origin}/about/redefined`);
    const rubbish = await read(`${site.origin}/about/rubbish`);
    expect(redefined).toMatchObject({ outcome: "complete", title: "About" });
    expect(rubbish).toMatchObject({ outcome: "complete", title: "About" });
    if (browser === "camoufox") {
      // Camoufox runs the reader's script apart from the page's, so the page's changes are not seen.
      expect(redefined.page).toEqual({ language: "en", canonical: [`${site.origin}/true`], headings: [{ level: 1, text: "True heading" }], words: 3 });
      expect(rubbish.page).toEqual({ headings: [{ level: 1, text: "True heading" }], words: 3 });
      return;
    }
    // In Chromium the page can lie about itself, in values of the right type and inside the limits.
    expect(redefined.page!.headings).toBeUndefined();
    for (const address of redefined.page!.canonical ?? []) expect(typeof address).toBe("string");
    expect(rubbish.page).toEqual({
      canonical: ["http://kept.test/", "x".repeat(2_000)],
      alternates: [{ language: "es", url: "http://kept.test/es" }],
      headings: Array(rubbish.page!.headings!.length).fill({ level: 2, text: "h".repeat(200) }),
      cut: [
        "a canonical address was cut at 2000 characters",
        "the headings were cut at 100",
        "a heading's text was cut at 200 characters",
        `the headings after the first ${rubbish.page!.headings!.length}: left out, because page is held to 20000 characters`,
      ],
    });
    expect(JSON.stringify(rubbish.page).length).toBeLessThanOrEqual(20_000);
  }, 60_000);

  it("says the robots header is unknown when the page's response is not known", async () => {
    const page = await read(`${site.origin}/about/sent-on`);
    expect(page).toMatchObject({ url: `${site.origin}/about/full`, page: { robotsTag: ["noindex, follow"] } });
    // agent-browser does not say which response is that of a page the tab was sent to; Playwright does.
    expect(page.page!.robotsHeader).toBe(driver === "playwright" ? "noarchive" : "unknown");
    expect(page.outcome).toBe(driver === "playwright" ? "complete" : "partial");
  }, 60_000);

  it("closes, and starts a new browser on the next read", async () => {
    // The page remembers a browser by its cookie, so a browser that was not ended would be welcomed back.
    expect((await read(`${site.origin}/visit`)).text).toBe("First visit.");
    expect((await read(`${site.origin}/visit`)).text).toBe("Welcome back.");
    const before = Date.now();
    const closed = await navigate({ operation: "close" });
    expect(closed).toMatchObject({ outcome: "complete", source: `${site.origin}/visit` });
    // The receipt: who ended the session, why, when, and what became of the browser. Only a browser the server started is ended.
    expect(closed.receipt).toMatchObject({
      provider: attached ? TEST_REMOTE : "local-process",
      account: attached ? "fixture" : null,
      endedBy: "caller",
      reason: "the caller asked to close",
      browser: attached ? "left running" : "ended",
    });
    expect(closed.receipt!.session).not.toBe("");
    const closedAt = Date.parse(closed.receipt!.closedAt);
    expect(closedAt).toBeGreaterThanOrEqual(before);
    expect(closedAt).toBeLessThanOrEqual(Date.now());
    if (remote !== undefined) expect(remote.alive()).toBe(true);
    expect(await read(`${site.origin}/visit`)).toMatchObject({ outcome: "complete", text: "First visit." });
    // Nothing was open after a close that found no session, so there is no receipt to give.
    await navigate({ operation: "close" });
    expect((await navigate({ operation: "close" })).receipt).toBeUndefined();
    expect(outsider.seen).toEqual([]);
  });
});
