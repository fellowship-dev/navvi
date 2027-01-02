import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { main } from "../bin/cli.js";
import { chromiumExecutablePath } from "../src/browser/launch.js";
import { WEBRTC_HELD_ARGS } from "../src/mcp/agent-browser.js";
import { attach, ATTACHABLE_BROWSERS } from "../src/mcp/attach.js";
import { DriverError, type PageDriver } from "../src/mcp/driver.js";
import { ProviderError, sessionOf, type LaunchRequest, type Provider, type ProviderSession } from "../src/mcp/provider.js";

/** Shared by `mcp.test.ts` and `provider.test.ts`. Not a test file: importing one test file from another runs its suite twice. */

export const REPO = resolve(import.meta.dirname, "..");
export const html = (title: string, body: string) => `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;

export interface Site {
  origin: string;
  /** `METHOD path` of every request that reached this server. */
  seen: string[];
  /** How many connections it accepted, also those that never sent a whole request. */
  connections(): number;
  close(): Promise<void>;
}

export async function listen(handler: http.RequestListener, onUpgrade?: (url: string) => void): Promise<Site> {
  const seen: string[] = [];
  let connections = 0;
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    handler(req, res);
  });
  server.on("connection", () => (connections += 1));
  server.on("upgrade", (req, socket) => {
    seen.push(`UPGRADE ${req.url}`);
    onUpgrade?.(req.url ?? "");
    socket.destroy();
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    seen,
    connections: () => connections,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

/** A port nothing listens on. */
export async function deadOrigin(): Promise<string> {
  const server = net.createServer();
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((done) => server.close(() => done()));
  return `http://127.0.0.1:${port}`;
}

/**
 * The made-up site the tests read. `outsider` is the server that stands for every origin that was not granted; the
 * pages point at it. `afterWorker` holds the answers kept back until the worker of `/worker` or `/shared-worker` has run.
 */
export function madeUpPages(outsider: () => Site, afterWorker: Array<() => void> = []): http.RequestListener {
  /** The answers of `/part/held`, kept until `/part/release` is asked for. */
  const held: Array<() => void> = [];
  return function pages(req: http.IncomingMessage, res: http.ServerResponse): void {
    const out = outsider().origin;
    const send = (status: number, body: string, headers: Record<string, string> = {}): void => {
      res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...headers }).end(body);
    };
    const asked = new URL(req.url ?? "/", "http://any.invalid");
    // Pages whose own document is whole and that ask for one thing more: `to`, as a script, or as data a script writes into the page.
    if (asked.pathname === "/part") {
      const to = JSON.stringify(asked.searchParams.get("to"));
      /** Runs `does` while navvi's own script takes the text: the script asks the body for it. */
      const whileRead = (does: string) => `Object.defineProperty(document.body, "innerText", { get() { ${does}; return "The ferry leaves at seven."; } });`;
      const ask: Record<string, string> = {
        script: `<script src=${to}></script>`,
        data: `<script>fetch(${to}).then((res) => res.text()).then((words) => document.body.append(words)).catch(() => {});</script>`,
        beacon: `<script>navigator.sendBeacon(${to}, "seen");</script>`,
        // Given up by the page once the headers have come, before the end.
        "given-up": `<script>const stop = new AbortController(); fetch(${to}, { signal: stop.signal }).then(() => stop.abort()).catch(() => {});</script>`,
        "sent-while-read": `<script>${whileRead(`fetch(${to}).catch(() => {})`)}</script>`,
        // The answer comes while the text is taken: the server holds it until the page's last request, and that one waits for its end.
        "answered-while-read": `<script>fetch(${to}).catch(() => {}); ${whileRead('const last = new XMLHttpRequest(); last.open("GET", "/part/release", false); last.send()')}</script>`,
      };
      return send(200, html("One more part", `<h1>One more part</h1><p>The ferry leaves at seven.</p>${ask[asked.searchParams.get("as") ?? "data"]}`));
    }
    switch (req.url) {
      case "/part/late":
        // Past the quiet half second after which the page's text is taken.
        setTimeout(() => void (res.destroyed || send(200, " And at nine.", { "content-type": "text/plain" })), 3_000).unref();
        return;
      case "/part/held":
        held.push(() => send(200, "Held.", { "content-type": "text/plain" }));
        return;
      case "/part/release":
        for (const answer of held.splice(0)) answer();
        setTimeout(() => void (res.destroyed || send(200, "", { "content-type": "text/plain" })), 300);
        return;
      case "/part/endless":
        res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" }).write("The first words");
        return;
      case "/part/reset":
        req.socket.resetAndDestroy();
        return;
      case "/part/unavailable":
        return send(503, "", { "content-type": "text/javascript" });
      case "/part/words":
        return send(200, " And at eight.", { "content-type": "text/plain" });
      case "/part/nothing":
        res.writeHead(204).end();
        return;
      case "/part/events":
        // A stream that stays open: it has answered, and has no end to wait for.
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" }).write("data: one\n\n");
        return;
      case "/healthy":
        return send(200, html("Healthy", `<h1>Healthy</h1><p>Every part of this page was answered.</p><img src="/no-such-picture" alt=""><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="">
          <script>fetch("/part/words"); fetch("/part/nothing"); new EventSource("/part/events"); fetch(URL.createObjectURL(new Blob(["x"])));</script>`));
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
      case "/sub-img":
        return send(200, html("Picture", `<h1>Picture</h1><p>This page shows a picture from another origin.</p><img src="${out}/picture.png" alt="">`));
      case "/sub-frame":
        return send(200, html("Frame", `<h1>Frame</h1><p>This page frames a page of another origin.</p><iframe src="${out}/frame"></iframe>`));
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
      case "/shared-worker":
        return send(200, html("Shared worker", `<h1>Shared worker</h1><p>This page starts a shared worker.</p><img src="/after-worker" alt="">
          <script>new SharedWorker("/shared.js");</script>`));
      case "/shared.js":
        // Asks in every way a worker has, one after the other: first the other origin, then its own, which shows that each way works here.
        return send(200, `const ask = async (base) => {
            try { importScripts(base + "/shared-part.js"); } catch {}
            await fetch(base + "/shared-fetch", { mode: "no-cors" }).catch(() => {});
            await new Promise((done) => { try { const socket = new WebSocket(base.replace("http", "ws") + "/shared-socket"); socket.onclose = socket.onerror = done; } catch { done(); } });
            await new Promise((done) => { const events = new EventSource(base + "/shared-events"); events.onopen = events.onerror = () => { events.close(); done(); }; });
          };
          ask("${out}").then(() => ask(self.location.origin)).then(() => fetch("/shared-worker-ran"));`, { "content-type": "text/javascript" });
      case "/shared-worker-ran":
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
}

/**
 * Made-up pages that say something about themselves: tags, headings, a robots header. Every other address is
 * answered by `otherwise`. `neighbour` is a second granted origin; the pages name it in their tags.
 */
export function pagesAboutThemselves(neighbour: () => Site, otherwise: http.RequestListener): http.RequestListener {
  return (req, res) => {
    const other = neighbour().origin;
    const send = (attributes: string, head: string, body: string, headers: http.OutgoingHttpHeaders = {}): void => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...headers }).end(`<!doctype html><html${attributes}><head><title>About</title>${head}</head><body>${body}</body></html>`);
    };
    switch (req.url) {
      case "/about/full":
        return send(' lang="en-GB"', `<link rel="canonical" href="${other}/ferry"><meta name="robots" content="noindex, follow">
          <link rel="alternate" hreflang="es" href="/es/ferry"><link rel="alternate" hreflang="x-default" href="${other}/ferry"><link rel="alternate" type="application/rss+xml" href="/feed">`,
          `<h1>Ferry  <em>times</em></h1><h2 style="display:none">Nobody sees this</h2><h2 style="visibility:hidden">Nor this</h2><h2> </h2><h3>Winter</h3><h4>Too deep</h4><h2>Summer</h2><p>Two boats.</p>`,
          { "x-robots-tag": "noarchive" });
      case "/about/bare":
        return send("", "", "<p>Three plain words</p>");
      case "/about/empty-tags":
        return send(' lang=""', '<link rel="canonical" href=""><link rel="canonical"><meta name="robots" content=" "><meta name="robots"><link rel="alternate" hreflang="" href="/es"><link rel="alternate" hreflang="es" href="">', "<h1></h1><p>Three plain words</p>");
      case "/about/twice":
        return send("", '<link rel="canonical" href="/one"><link rel="Canonical" href="/two"><link rel="canonical" href="/one"><meta name="robots" content="index"><meta name="ROBOTS" content="noindex">', "<p>Says two things.</p>", { "x-robots-tag": ["noindex", "otherbot: none"] });
      case "/about/relative":
        return send("", '<base href="/deep/"><link rel="canonical" href="page?a=1&amp;b=2"><link rel="alternate" hreflang="es" href="../es/page">', "<p>Relative addresses.</p>");
      case "/about/spaces":
        return send("", '<link rel="canonical" href=" /two  spaces ">', "<p>Spaces.</p>");
      case "/about/boxless-heading":
        // `display: contents` gives an element no box of its own, and shows what is in it.
        return send("", "", '<h1 style="display:contents">Shown without a box</h1><p>Two words</p><div style="display:none"><h2 style="display:contents">Not shown</h2></div>');
      case "/about/boxless-body":
        return send("", "<style>body { display: contents }</style>", "<h1>Boxless body</h1><p>Two words</p>");
      case "/about/many":
        return send("", "", Array.from({ length: 101 }, (_, i) => `<h2>Part ${i + 1}</h2>`).join(""));
      case "/about/hundred":
        return send("", "", Array.from({ length: 100 }, (_, i) => `<h2>${i === 0 ? "n".repeat(200) : `Part ${i + 1}`}</h2>`).join(""));
      case "/about/long-heading":
        // The character after the limit is a space, and more follows it.
        return send("", "", `<h1>${"n".repeat(200)} and more</h1><p>Words.</p>`);
      case "/about/long-text":
        return send("", "", `<p>${"tide ".repeat(6_000)}</p>`);
      case "/about/picture":
        return send("", "", `<p>Shows a picture of the other origin.</p><img src="${other}/picture.png" alt="">`);
      case "/about/redefined":
        // Its own script answers the questions a reader asks of the document.
        return send(' lang="en"', '<link rel="canonical" href="/true">', `<h1>True heading</h1><p>Redefined.</p><script>
          const rubbish = { getAttribute: () => ({ not: "text" }), getClientRects: () => [1], innerText: 42, localName: "h9", tagName: "H9" };
          document.querySelector = () => "rubbish"; document.querySelectorAll = () => [rubbish, rubbish];</script>`);
      case "/about/rubbish":
        // Its own script answers in place of the reader's, with fields of the wrong type and far over every limit.
        return send("", "", `<h1>True heading</h1><p>Rubbish.</p><script>
          const own = JSON.stringify;
          JSON.stringify = (value, ...rest) => own(value && value.linksCut !== undefined ? { ...value, links: [], page: {
            language: { a: 1 }, canonical: [7, null, "", "http://kept.test/", "x".repeat(9000)], robotsTag: "noindex", robotsHeader: "forged", extra: "field",
            alternates: [{ language: "es" }, "es", { language: "es", url: "http://kept.test/es", more: 1 }],
            headings: [{ level: 9, text: "nine" }, { level: 1, text: 5 }, ...Array(500).fill({ level: 2, text: "h".repeat(900) })], words: -4 } } : value, ...rest);</script>`);
      case "/about/sent-on":
        return send("", '<meta http-equiv="refresh" content="0; url=/about/full">', "<p>Sends the tab on.</p>");
      default:
        return otherwise(req, res);
    }
  };
}

/** Runs the `navvi` command in this process, with a stdin that has ended. */
export async function cli(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (chunk) => (out += chunk));
  stderr.on("data", (chunk) => (err += chunk));
  const stdin = new PassThrough();
  stdin.end();
  const code = await main(argv, { stdin, stdout, stderr, env: {}, cwd: REPO });
  return { code, stdout: out, stderr: err };
}

/** A session around a driver a test made, for a `Navigator` that is tested without a provider. */
export function fakeSession(driver: PageDriver): ProviderSession {
  return sessionOf({ id: "fake-1", provider: "fake", account: null, endpoint: null, expiry: { idleMs: null, leaseMs: null }, starting: Promise.resolve(driver) });
}

// ------------------------------------------------ the test-remote fixture

/** A Chromium this test started by itself, the way a provider would: navvi did not launch it and is only given its DevTools endpoint. */
export interface RemoteChromium {
  /** `http://127.0.0.1:<port>`. */
  endpoint: string;
  pid: number;
  /** Whether the process is still there. */
  alive(): boolean;
  stop(): Promise<void>;
}

/**
 * Starts Chromium with a remote-debugging port on loopback. `heldWebRtc: false`
 * leaves out the switches that hold WebRTC to a proxy, which only a browser's
 * starter can give.
 */
export async function startRemoteChromium(spec: { heldWebRtc?: boolean } = {}): Promise<RemoteChromium> {
  const profile = await mkdtemp(join(tmpdir(), "navvi-remote-"));
  const args = [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--disable-background-networking",
    "--disable-component-update",
    // CI runners and containers do not allow Chromium's own sandbox.
    "--no-sandbox",
    ...(spec.heldWebRtc === false ? [] : WEBRTC_HELD_ARGS),
    "about:blank",
  ];
  const child: ChildProcess = spawn(chromiumExecutablePath(), args, { stdio: ["ignore", "ignore", "pipe"] });
  let exited = false;
  child.once("exit", () => (exited = true));
  const endpoint = await new Promise<string>((found, failed) => {
    let said = "";
    const timer = setTimeout(() => failed(new Error(`Chromium did not open a DevTools port: ${said.slice(0, 400)}`)), 30_000);
    child.stderr?.on("data", (chunk) => {
      said += chunk;
      const port = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(said)?.[1];
      if (port === undefined) return;
      clearTimeout(timer);
      found(`http://127.0.0.1:${port}`);
    });
    child.once("exit", () => {
      clearTimeout(timer);
      failed(new Error(`Chromium ended before it opened a DevTools port: ${said.slice(0, 400)}`));
    });
  });
  return {
    endpoint,
    pid: child.pid!,
    alive: () => !exited,
    stop: async () => {
      if (!exited) {
        const gone = new Promise<void>((done) => child.once("exit", () => done()));
        child.kill("SIGKILL");
        await gone;
      }
      await rm(profile, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
    },
  };
}

export const TEST_REMOTE = "test-remote";
/** What the stand-in `local-process` of `mcp-test-remote-server.ts` writes to stderr when it is asked for a browser. */
export const FALLBACK_SEEN = "navvi-test: local-process was asked for a browser";

/**
 * The provider only tests have: it launches nothing. Its browser is the
 * Chromium at `endpoint`, started somewhere else, and every session is an
 * attach through the seam. `reconnect` knows the sessions it launched by their
 * id and comes back to the same browser. Two ways to make it a provider whose
 * reconnect does not work: `reconnectTo` sends it to another browser, and
 * `reconnectNeverReady` hands back a session that does not become ready.
 */
export function testRemote(endpoint: string, over: { reconnectTo?: string; reconnectNeverReady?: boolean } = {}): Provider {
  const launched = new Set<string>();
  const session = (id: string, at: string, request: LaunchRequest, starting: Promise<PageDriver> = attach(at, request)): ProviderSession => {
    const made = sessionOf({ id, provider: TEST_REMOTE, account: request.account, endpoint: at, expiry: { idleMs: null, leaseMs: null }, starting });
    // A closed session is gone: its id cannot be reconnected to.
    return { ...made, close: (cause) => (launched.delete(id), made.close(cause)) };
  };
  return {
    name: TEST_REMOTE,
    account: "required",
    browsers: ATTACHABLE_BROWSERS,
    launch: async (request) => {
      // Made up here: an endpoint can carry a key, and a session id is printed in every receipt.
      const id = `${TEST_REMOTE}-${randomUUID()}`;
      launched.add(id);
      return session(id, endpoint, request);
    },
    reconnect: async (id, request) => {
      if (!launched.has(id)) throw new ProviderError(`${TEST_REMOTE} has no session ${id}`);
      const starting = over.reconnectNeverReady ? Promise.reject(new DriverError("the browser did not answer after the reconnect")) : undefined;
      return session(id, over.reconnectTo ?? endpoint, request, starting);
    },
  };
}

/** The server in `mcp-test-remote-server.ts`, started as its own process with a real MCP client on its stdio. */
export async function connectTestRemote(spec: { endpoint: string; origins: string[]; provider?: string; browser?: string }): Promise<{ client: Client; stderr: () => string }> {
  let stderr = "";
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", resolve(REPO, "tests/mcp-test-remote-server.ts")],
    cwd: REPO,
    env: {
      ...(process.env as Record<string, string>),
      NAVVI_TEST_REMOTE_ENDPOINT: spec.endpoint,
      NAVVI_TEST_ORIGINS: JSON.stringify(spec.origins),
      NAVVI_TEST_PROVIDER: spec.provider ?? `${TEST_REMOTE}:fixture`,
      NAVVI_TEST_BROWSER: spec.browser ?? "chromium",
      // Settings that would send loopback requests around a proxy; the server must not let them reach the browser.
      NO_PROXY: "127.0.0.1,localhost",
      no_proxy: "127.0.0.1,localhost",
    },
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk) => (stderr += chunk));
  const client = new Client({ name: "navvi-test", version: "0" });
  await client.connect(transport);
  return { client, stderr: () => stderr };
}
