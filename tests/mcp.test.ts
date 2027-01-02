import http from "node:http";
import net from "node:net";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaultBrowser } from "../src/input/schema.js";
import { DriverError, type PageCapture, type PageDriver } from "../src/mcp/driver.js";
import { CANARY_TITLE, CANARY_URL, QUIET_LIMIT_MS, QUIET_MS, RESOLVE_TIMEOUT_MS, startGateway, type Gateway } from "../src/mcp/gateway.js";
import { GrantError, parseGrant, parseOrigin } from "../src/mcp/grant.js";
import { LIMITS, Navigator, type NavigateResult } from "../src/mcp/navigator.js";
import { parsePageContent } from "../src/mcp/page.js";
import { INTERRUPTED_ATTEMPTS, openWithRetry } from "../src/mcp/playwright.js";
import { cli, connectTestRemote, deadOrigin, fakeSession, html, listen, REPO, startRemoteChromium, TEST_REMOTE, type RemoteChromium, type Site } from "./mcp-helpers.js";

/**
 * The MCP server, from the outside: a real MCP client starts `navvi mcp` over
 * stdio and reads made-up pages from a server in this file. A second server,
 * the outsider, stands for every origin that was not granted; it counts what
 * reaches it, and the count has to stay at zero.
 *
 * The browser is the one `NAVVI_BROWSER` names (Camoufox when it is unset), so
 * the same file proves both drivers. With `NAVVI_TEST_PROVIDER=test-remote` the
 * client tests run once more against a Chromium this file starts by itself and
 * the server only attaches to: the same pages, the same grant, the same outcomes.
 */

let outsider: Site;
let site: Site;
/** Answers held until the service worker of `/worker` has made both its requests. */
const afterWorker: Array<() => void> = [];

function pages(req: http.IncomingMessage, res: http.ServerResponse): void {
  const out = outsider.origin;
  const send = (status: number, body: string, headers: Record<string, string> = {}): void => {
    res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...headers }).end(body);
  };
  switch (req.url) {
    case "/":
      return send(200, html("Harbour Notes", `<h1>Harbour Notes</h1><p>The ferry leaves at seven.</p><p style="display:none">words nobody can see</p>
        <nav><a href="/tides">Tide table</a> <a href="${out}/elsewhere">Elsewhere</a> <a href="/leaves">Leaves</a> <a href="mailto:keeper@example.com">Write</a></nav>`));
    case "/tides":
      return send(200, html("Tide table", "<h1>Tide table</h1><p>High water at noon.</p><a href='/'>Back</a>"));
    case "/leaves":
      return send(302, "", { location: `${out}/landed` });
    case "/hops":
      return send(302, "", { location: "/tides" });
    case "/embeds":
      return send(200, html("Borrowed parts", `<h1>Borrowed parts</h1><p>This page asks another origin for things.</p>
        <img src="${out}/picture.png" alt=""><iframe src="${out}/frame"></iframe>
        <script>fetch("${out}/data").catch(() => {}); try { new WebSocket("${out.replace("http", "ws")}/socket"); } catch {}</script>`));
    case "/empty":
      return send(200, "");
    case "/unseen":
      return send(200, html("Unseen", '<p style="display:none">all of it is hidden</p>'));
    case "/hidden-part":
      return send(200, html("Hidden part", '<p hidden>Invisible words</p><button aria-label="Share"></button>'));
    case "/hidden-body":
      return send(200, '<!doctype html><html><head><title>Hidden body</title></head><body style="display:none">Hidden sentence. <a href="/tides">A link nobody sees</a></body></html>');
    case "/label":
      return send(200, html("Label", `<p>One link has a very long name.</p><a href="/tides">${"n".repeat(240)}</a> <a href="/">Short</a>`));
    case "/boundary":
      // The character after each limit is a space, and more follows it.
      return send(200, html("Boundary", `<p>${"x".repeat(20_000)} and more words after the limit</p>`));
    case "/boundary-label":
      return send(200, html("Boundary label", `<p>One link's name runs past the limit at a space.</p><a href="/tides">${"n".repeat(200)} and more</a>`));
    case "/exact":
      // 19,799 characters, a space and a 200-character link: exactly at the text limit and at the label limit.
      return send(200, html("Exact", `<p>${"x".repeat(19_799)} <a href="/tides">${"n".repeat(200)}</a></p>`));
    case "/chapters":
      return send(200, html("Chapters", `<h1>Chapters</h1><ol>${Array.from({ length: 12 }, (_, i) => `<li><a href="/chapter/${i + 1}">Chapter ${i + 1}</a></li>`).join("")}</ol>`));
    case "/many":
      return send(200, html("Many", `<p>More links than one result holds.</p>${Array.from({ length: 201 }, (_, i) => `<a href="/n/${i + 1}">n${i + 1}</a> `).join("")}`));
    case "/visit": {
      const returning = (req.headers.cookie ?? "").includes("visited=yes");
      return send(200, html("Visit", `<p>${returning ? "Welcome back." : "First visit."}</p>`), { "set-cookie": "visited=yes; Path=/" });
    }
    case "/broken":
      return send(500, html("Broken", "<h1>It broke</h1>"));
    case "/based":
      return send(200, html("Based", '<h1>Based</h1><a href="page">Relative to the base</a>').replace("<head>", '<head><base href="/deep/">'));
    case "/long":
      return send(200, html("Long", `<p>${"tides".repeat(4_050)}</p>`));
    case "/sub-ws":
      return send(200, html("Socket", `<h1>Socket</h1><p>This page opens a socket to another origin and asks it for nothing else.</p>
        <script>try { new WebSocket("${out.replace("http", "ws")}/socket"); } catch {}</script>`));
    case "/sub-fetch":
      return send(200, html("Fetch", `<h1>Fetch</h1><p>This page fetches from another origin.</p><script>fetch("${out}/data").catch(() => {});</script>`));
    case "/sub-fetch-late":
      // Asked for a moment after the page has loaded.
      return send(200, html("Late fetch", `<h1>Late fetch</h1><p>This page fetches from another origin once it has loaded.</p>
        <script>addEventListener("load", () => setTimeout(() => fetch("${out}/late").catch(() => {}), 100));</script>`));
    case "/sub-meta":
      return send(200, html("Refresh", "<h1>Refresh</h1><p>This page sends the tab to another origin.</p>").replace("<head>", `<head><meta http-equiv="refresh" content="0; url=${out}/landed">`));
    case "/sub-location":
      return send(200, html("Location", `<h1>Location</h1><p>This page sends the tab to another origin.</p><script>location.href = "${out}/landed";</script>`));
    case "/sub-form":
      return send(200, html("Form", `<h1>Form</h1><p>This page sends a form to another origin.</p>
        <form id="go" method="post" action="${out}/landed"><input name="word" value="tide"></form><script>document.getElementById("go").submit();</script>`));
    case "/sub-inside":
      // The tab is sent on, and stays inside the grant.
      return send(200, html("Refresh inside", "<h1>Refresh inside</h1><p>This page sends the tab to another page of its own origin.</p>").replace("<head>", '<head><meta http-equiv="refresh" content="0; url=/tides">'));
    case "/sub-inside-broken":
      return send(200, html("Location inside", '<h1>Location inside</h1><p>This page sends the tab to a page of its own origin that fails.</p><script>location.href = "/broken";</script>'));
    case "/sub-hops":
      // The tab is sent to an address that redirects before it answers.
      return send(200, html("Refresh to a redirect", "<h1>Refresh to a redirect</h1><p>This page sends the tab to an address that redirects.</p>").replace("<head>", '<head><meta http-equiv="refresh" content="0; url=/hops">'));
    case "/sub-hops-broken":
      return send(200, html("Location to a redirect", '<h1>Location to a redirect</h1><p>This page sends the tab to an address that redirects to a page that fails.</p><script>location.href = "/hops-broken";</script>'));
    case "/hops-broken":
      return send(302, "", { location: "/broken" });
    case "/sub-slow":
      // The tab is sent to a page that shows its text at once and finishes loading two seconds later.
      return send(200, html("Refresh to a slow page", "<h1>Refresh to a slow page</h1><p>This page sends the tab to a page that loads slowly.</p>").replace("<head>", '<head><meta http-equiv="refresh" content="0; url=/slow">'));
    case "/slow":
      return send(200, html("Slow page", '<h1>Slow page</h1><p>This page fetches from another origin when its last script arrives.</p><script src="/slow.js"></script>'));
    case "/slow.js":
      setTimeout(() => void (res.destroyed || send(200, `fetch("${out}/from-slow").catch(() => {});`, { "content-type": "text/javascript" })), 2_000);
      return;
    case "/sub-self":
      // A form sent to the page's own address, which answers with a redirect to the slow page.
      if (req.method === "POST") return send(302, "", { location: "/slow" });
      return send(200, html("Form to itself", `<h1>Form to itself</h1><p>This page sends a form to its own address.</p>
        <form id="go" method="post" action="/sub-self"><input name="word" value="tide"></form><script>document.getElementById("go").submit();</script>`));
    case "/sub-back":
      // The tab is sent away once, and the address it is sent to redirects back here.
      return send(200, html("There and back", `<h1>There and back</h1><p>This page sends the tab away once and it comes back.</p>
        <script>if (!sessionStorage.getItem("back")) { sessionStorage.setItem("back", "1"); location.href = "/hop-back"; }</script>`));
    case "/hop-back":
      return send(302, "", { location: "/sub-back" });
    case "/sub-stuck":
      return send(200, html("Refresh to a stuck page", "<h1>Refresh to a stuck page</h1><p>This page sends the tab to a page that does not finish loading.</p>").replace("<head>", '<head><meta http-equiv="refresh" content="0; url=/stuck">'));
    case "/stuck":
      return send(200, html("Stuck page", '<h1>Stuck page</h1><p>The picture of this page is not answered in time.</p><img src="/never" alt="">'));
    case "/never":
      // Answered long after the read has given up.
      setTimeout(() => void (res.destroyed || send(200, "", { "content-type": "image/gif" })), 20_000).unref();
      return;
    case "/sub-late-leave":
      // The tab is sent to an address of this origin that answers two seconds later, with a redirect to another origin.
      return send(200, html("Refresh to a late redirect", "<h1>Refresh to a late redirect</h1><p>This page sends the tab to an address that redirects to another origin after a while.</p>").replace("<head>", '<head><meta http-equiv="refresh" content="0; url=/late-leave">'));
    case "/late-leave":
      setTimeout(() => void (res.destroyed || send(302, "", { location: `${out}/landed` })), 2_000).unref();
      return;
    case "/sub-forbidden":
      return send(200, html("Location to a forbidden page", '<h1>Location to a forbidden page</h1><p>This page sends the tab to a page of its own origin that answers 403.</p><script>location.href = "/forbidden";</script>'));
    case "/forbidden":
      return send(403, html("Forbidden", "<h1>Not for you</h1>"));
    case "/sub-twice":
    case "/sub-twice-broken":
      // The tab is sent to a page that loads and, a moment later, sends it on again.
      return send(200, html("Sent on twice", "<h1>Sent on twice</h1><p>This page sends the tab to a page that sends it on again.</p>").replace("<head>", `<head><meta http-equiv="refresh" content="0; url=${req.url === "/sub-twice" ? "/second" : "/second-broken"}">`));
    case "/second":
    case "/second-broken":
      // Its last script arrives two seconds later, so the read is already waiting for this page when it sends the tab on.
      return send(200, html("Second", `<h1>Second</h1><p>This page sends the tab on once it has loaded.</p>
        <script>addEventListener("load", () => setTimeout(() => { location.href = "${req.url === "/second" ? "/tides" : "/broken"}"; }, 100));</script><script src="/wait.js"></script>`));
    case "/wait.js":
      setTimeout(() => void (res.destroyed || send(200, "", { "content-type": "text/javascript" })), 2_000).unref();
      return;
    case "/worker":
      // The picture is answered only when the worker has run, so the page has not loaded before the worker's requests were made.
      return send(200, html("Worker", `<h1>Worker</h1><p>This page installs a service worker.</p><img src="/after-worker" alt="">
        <script>navigator.serviceWorker.register("/sw.js").catch(() => {});</script>`));
    case "/sw.js":
      return send(200, `self.addEventListener("install", (event) => { self.skipWaiting(); event.waitUntil(fetch("${out}/from-worker").catch(() => {}).then(() => fetch("/worker-ran")).catch(() => {})); });`, { "content-type": "text/javascript" });
    case "/worker-ran":
      for (const answer of afterWorker.splice(0)) answer();
      return send(200, "ok");
    case "/after-worker": {
      const answer = (): void => {
        clearTimeout(timer);
        if (!res.writableEnded) send(200, "", { "content-type": "image/gif" });
      };
      // A browser whose worker never runs still gets its answer, and the test then fails on what it asserts.
      const timer = setTimeout(answer, 15_000);
      afterWorker.push(answer);
      return;
    }
    default:
      return send(404, html("Not found", "<h1>Not found</h1>"));
  }
}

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

describe("the gateway", () => {
  let gateway: Gateway;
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
    const quick = await startGateway(parseGrant([site.origin], ["127.0.0.1"]), undefined, { quietMs: 200, quietLimitMs: 1_000 });
    const elapsed = async (): Promise<number> => {
      const started = Date.now();
      await quick.quiet();
      return Date.now() - started;
    };
    // Nothing has arrived: the moment comes as soon as it can, counted from the call.
    const idle = await elapsed();
    expect(idle).toBeGreaterThanOrEqual(180);
    expect(idle).toBeLessThan(600);
    // A request that arrives during the wait moves the moment.
    const late = settle(100).then(() => viaGateway(quick, `${site.origin}/tides`));
    const moved = await elapsed();
    expect(moved).toBeGreaterThanOrEqual(280);
    expect(moved).toBeLessThan(900);
    await late;
    // A page that keeps asking holds its read no longer than the limit.
    const asking = setInterval(() => void viaGateway(quick, `${site.origin}/tides`).catch(() => undefined), 50);
    const held = await elapsed();
    clearInterval(asking);
    expect(held).toBeGreaterThanOrEqual(950);
    expect(held).toBeLessThan(1_600);
    expect([QUIET_MS, QUIET_LIMIT_MS]).toEqual([500, 3_000]);
    await quick.close();
  });

  it("is not quiet while a request waits for its decision", async () => {
    const port = new URL(site.origin).port;
    const named = `http://harbour.example:${port}`;
    const before = site.seen.length;
    // The name takes 400 ms to resolve, to loopback, which was not allowed: the request is refused when it has.
    const slow = await startGateway(
      parseGrant([named]),
      async () => {
        await settle(400);
        return ["127.0.0.1"];
      },
      { quietMs: 100, quietLimitMs: 2_000 },
    );
    const undecided = viaGateway(slow, `${named}/tides`);
    // Longer than the quiet time after the request arrived, and it is still undecided.
    await settle(200);
    const started = Date.now();
    await slow.quiet();
    // The decision comes 200 ms after this call. Counting arrivals alone, the moment would have come after 100.
    expect(Date.now() - started).toBeGreaterThanOrEqual(170);
    expect((await undecided).status).toBe(403);
    await slow.close();
    expect(site.seen.length).toBe(before);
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
    expect(LIMITS).toEqual({ textChars: 20_000, links: 200, linkTextChars: 200 });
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
    for (const answer of [undefined, null, 7, "not json", "[1,2]", '"text"', { text: 7, links: "x", textCut: "yes" }]) expect(parsePageContent(answer), String(answer)).toEqual(empty);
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
    site = await listen(pages);
    dead = await deadOrigin();
    if (attached) {
      remote = await startRemoteChromium();
      const server = await connectTestRemote({ endpoint: remote.endpoint, origins: [site.origin, dead], provider });
      client = server.client;
      return;
    }
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", resolve(REPO, "bin/cli.ts"), "mcp", "--provider", provider, "--allow-origin", site.origin, "--allow-origin", dead, "--allow-private-host", "127.0.0.1"],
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
    expect(direct).toMatchObject({ outcome: "denied", source: `${outsider.origin}/elsewhere`, granted: [site.origin, dead] });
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
    expect(page).toMatchObject({ source: `${site.origin}/worker`, title: "Worker", outcome: WORKER_OUTCOME[browser] });
    expect(page.refused).toEqual(WORKER_OUTCOME[browser] === "partial" ? [outsider.origin] : undefined);
    // The worker ran and reached its own origin after its other request was stopped.
    expect(site.seen).toContain("GET /worker-ran");
    await settle(500);
    expect(outsider.seen).toEqual([]);
  }, 60_000);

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
        expect(page, `${path}, read ${round}`).toMatchObject({ outcome: "partial", refused: [outsider.origin], granted: [site.origin, dead] });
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
        expect(page, `${path}, read ${round}`).toMatchObject({ outcome: "denied", source: `${site.origin}${path}`, reason: `the page redirected to ${outsider.origin}, which is not a granted origin`, granted: [site.origin, dead] });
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
