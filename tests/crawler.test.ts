import http from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildCrawleeLaunchContext, profileDir } from "../src/browser/launch.js";
import { missingBrowser } from "../src/browser/relaunch.js";
import { RecordedChooser } from "../src/chooser/recorded.js";
import { ProxyConfiguration } from "crawlee";
import { NavviError } from "../src/billing/budget.js";
import { loadListSources, makeRequestGuard, proxyOptionsFor, resolveProxy, runCrawl, type CrawlActor, type CrawlProxyOptions } from "../src/replay/crawler.js";
import { ScraperStore } from "../src/scraper/store.js";
import { SCRAPER_VERSION, cacheKey, type CompiledScraper, type TraceStep } from "../src/scraper/schema.js";
import { groupByTemplate } from "../src/template/index.js";
import { F, PAYLOAD_IDS, RoutingChooser, datasetItems, fixtureInput, makeActor, makeDeps, payloadRoutes } from "./helpers.js";
import { startFixtureServer, type FixtureServer } from "./server.js";

let server: FixtureServer;
let dir: string;

beforeAll(async () => {
  server = await startFixtureServer();
  dir = mkdtempSync(join(tmpdir(), "navvi-crawler-"));
});

afterAll(async () => {
  await server?.close();
  rmSync(dir, { recursive: true, force: true });
});

const PRODUCTS = [
  "amoxicilina-500-mg", "atorvastatina-20-mg", "clotrimazol-crema", "diclofenaco-gel", "ibuprofeno-400-mg", "loratadina-10-mg",
  "losartan-50-mg", "metformina-850-mg", "omeprazol-20-mg", "paracetamol-500-mg", "salbutamol-inhalador", "vitamina-c-1-g",
];
const productUrls = () => PRODUCTS.map((s) => `${server.baseUrl}/demo/pharmacy-v1/producto/${s}.html`);

/** A tiny server in the test: a JSON list source and a page with a subresource on a private port. */
function startHelperServer(routes: Record<string, { type: string; body: string }>): Promise<{ baseUrl: string; close(): Promise<void> }> {
  const srv = http.createServer((req, res) => {
    const route = routes[new URL(req.url ?? "/", "http://127.0.0.1").pathname];
    if (!route) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": route.type });
    res.end(route.body);
  });
  return new Promise((resolve) => {
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((r) => srv.close(() => r())) });
    });
  });
}

function seeded(over: Partial<CompiledScraper> & { templateKey: string; cacheKey: string }): CompiledScraper {
  return {
    version: SCRAPER_VERSION,
    profile: "store",
    chooser: "agent",
    mode: "list",
    entry: { mode: "direct", url: "" },
    trace: [],
    pagination: { mode: "none" },
    detail: null,
    createdAt: new Date().toISOString(),
    fields: {},
    ...over,
  };
}

function keyFor(urls: string[], input: { goal?: string; description?: string; fields: string[]; profile: "store" | "local" }): { templateKey: string; cacheKey: string } {
  const templateKey = [...groupByTemplate(urls).keys()][0]!;
  return { templateKey, cacheKey: cacheKey(templateKey, input) };
}

describe("launch context (KTD4)", () => {
  it("camoufox sets useFingerprints false with the firefox launcher; chromium sets it true", async () => {
    // Building the Camoufox context needs the downloaded browser; CI installs only Chromium.
    let camoufox: Awaited<ReturnType<typeof buildCrawleeLaunchContext>> | null = null;
    try {
      camoufox = await buildCrawleeLaunchContext({ browser: "camoufox", headed: false, storageDir: dir, profileDomain: "example.com", profileName: "store" });
    } catch (error) {
      if (missingBrowser(error) !== "camoufox") throw error;
      console.warn("camoufox not installed here; skipping the camoufox half of the launch-context test");
    }
    if (camoufox) {
      expect(camoufox.browserPoolOptions.useFingerprints).toBe(false);
      expect(camoufox.launchContext.launcher?.name()).toBe("firefox");
      expect(camoufox.launchContext.userDataDir).toBe(profileDir({ browser: "camoufox", headed: false, storageDir: dir, profileDomain: "example.com", profileName: "store" }));
      expect(camoufox.launchContext.launchOptions?.headless).toBe(true);
    }

    const chrome = await buildCrawleeLaunchContext({ browser: "chromium", headed: true });
    expect(chrome.browserPoolOptions.useFingerprints).toBe(true);
    expect(chrome.launchContext.launcher?.name()).toBe("chromium");
    expect(chrome.launchContext.userDataDir).toBeUndefined();
    expect(chrome.launchContext.launchOptions?.headless).toBe(false);
  });
});

describe("request guard (R26)", () => {
  it("allows the fixture host only on the ports the run was given; refuses other private hosts and ports", () => {
    const guard = makeRequestGuard(["127.0.0.1"], [`${server.baseUrl}/fixtures/redirect-private.html`]);
    expect(guard(`${server.baseUrl}/fixtures/python-jobs.html`)).toBe(true);
    expect(guard("http://127.0.0.1:9/")).toBe(false);
    expect(guard("http://localhost:9222/json")).toBe(false);
    expect(guard("http://169.254.169.254/latest/meta-data/")).toBe(false);
    expect(guard("https://example.org/a")).toBe(true);
    expect(guard("data:text/plain,x")).toBe(true);
    expect(guard("file:///etc/passwd")).toBe(false);
  });
});

/**
 * U11 / KTD12: the DNS check behind the static guard. A list URL whose public
 * name resolves to a private address is never fetched, and a page's
 * subresource on such a name is aborted by the route guard.
 */
describe("DNS check (R15, KTD12)", () => {
  const privateName = async (host: string): Promise<string[]> => {
    if (host === "lists.example.com" || host === "assets.example.com") return ["10.0.0.5"];
    throw new Error(`ENOTFOUND ${host}`);
  };

  it("does not fetch a list whose name resolves to 10.0.0.5, and fails closed on a resolver error", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const logged: string[] = [];
    try {
      const urls = await loadListSources([], ["https://lists.example.com/urls.txt", "https://nowhere.example.com/urls.txt"], [], undefined, (m) => logged.push(m), privateName);
      expect(urls).toEqual([]);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(logged.join("\n")).toMatch(/lists\.example\.com.*private/);
      expect(logged.join("\n")).toMatch(/nowhere\.example\.com/);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("the route guard aborts a subresource whose name resolves to a private address", async () => {
    const helper = await startHelperServer({
      "/page.html": { type: "text/html; charset=utf-8", body: `<!doctype html><title>P</title><h1>Internal page</h1><img src="http://assets.example.com/x.png" alt="">` },
    });
    try {
      const actor = makeActor(dir);
      const startUrls = [`${helper.baseUrl}/page.html`];
      const key = keyFor(startUrls, { fields: ["heading"], profile: "store" });
      const store = await ScraperStore.open({ actor });
      await store.put(
        seeded({
          ...key,
          mode: "record",
          entry: { mode: "direct", url: startUrls[0]! },
          fields: { heading: { alternatives: [{ selector: "h1", fingerprint: { samples: ["Internal page"], shape: "text" } }] } },
        }),
      );
      const resolved: string[] = [];
      const summary = await runCrawl(
        fixtureInput({ startUrls, mode: "record", fields: F("heading") }),
        makeDeps(dir, actor, new RecordedChooser({ fixture: "crawler/empty" }), { resolveHost: async (host: string) => { resolved.push(host); return privateName(host); } }),
      );
      expect(summary.status).toBe("succeeded");
      expect(summary.blockedRequests).toBe(1);
      expect(resolved).toContain("assets.example.com");
      // the allowlisted fixture host is an IP literal: never resolved
      expect(resolved).not.toContain("127.0.0.1");
    } finally {
      await helper.close();
    }
  }, 60_000);
});

describe("list sources (R34)", () => {
  it("expands a JSON or plain-text URL list and policy-checks every entry", async () => {
    const helper = await startHelperServer({
      "/urls.json": { type: "application/json", body: JSON.stringify(["https://example.org/a", { url: "https://example.org/b" }, "http://10.0.0.5/private"]) },
      "/urls.txt": { type: "text/plain; charset=utf-8", body: "# comment\nhttps://example.org/c\n\nhttps://example.org/d\nftp://example.org/e\n" },
    });
    try {
      const urls = await loadListSources([`${helper.baseUrl}/urls.json`, `${helper.baseUrl}/urls.txt`, "https://example.org/page.html"], [], ["127.0.0.1"]);
      expect(urls).toEqual(["https://example.org/a", "https://example.org/b", "https://example.org/c", "https://example.org/d", "https://example.org/page.html"]);
    } finally {
      await helper.close();
    }
  });
});

describe("crawler runs", () => {
  const consoleSpies: Array<ReturnType<typeof vi.spyOn>> = [];
  afterEach(() => {
    for (const s of consoleSpies.splice(0)) s.mockRestore();
  });

  it("compiles python-jobs once, runs one direct list request and stores the scraper", async () => {
    const actor = makeActor(dir);
    const chooser = new RecordedChooser({ fixture: "compile/python-jobs" });
    const raw = { startUrls: [`${server.baseUrl}/fixtures/python-jobs.html`], mode: "list", fields: F("title", "company", "location", "date", "link"), description: "python job listing" };
    const observed: string[] = [];
    const onPage = async (page: import("playwright").Page) => { observed.push(page.url()); };
    const summary = await runCrawl(fixtureInput(raw), { ...makeDeps(dir, actor, chooser), onPage });
    expect(observed.length).toBeGreaterThan(0);
    expect(observed.every((url) => url === "about:blank")).toBe(true);
    const observedBeforeReplay = observed.length;
    expect(summary.status).toBe("succeeded");
    expect(summary.templates).toBe(1);
    expect(summary.cacheHit).toBe(false);
    expect(summary.requests).toEqual({ compile: 1, list: 1, record: 0 });
    expect(summary.traceReplays).toBe(0);
    expect(summary.items).toBe(25);
    expect(summary.pages).toBe(1);
    expect(summary.chooser?.questions).toBe(7);

    const items = await datasetItems(actor);
    expect(items).toHaveLength(25);
    for (const item of items) {
      expect(item.link).toMatch(new RegExp(`^${server.baseUrl}/fixtures/jobs/\\d+\\.html$`));
      expect(item._source).toBe(`${server.baseUrl}/fixtures/python-jobs.html`);
    }

    const store = await ScraperStore.open({ actor });
    const key = keyFor(raw.startUrls, { description: raw.description, fields: raw.fields.map((f) => f.name), profile: "store" });
    const stored = await store.get(key.cacheKey);
    expect(stored?.entry.mode).toBe("direct");
    expect(stored?.mode).toBe("list");

    // second run, same store: no chooser call, cache hit
    const empty = new RecordedChooser({ fixture: "crawler/empty" });
    const again = await runCrawl(fixtureInput(raw), { ...makeDeps(dir, actor, empty), onPage });
    expect(observed.length).toBeGreaterThan(observedBeforeReplay);
    expect(again.cacheHit).toBe(true);
    expect(again.status).toBe("succeeded");
    expect(again.items).toBe(25);
    expect(again.requests).toEqual({ compile: 0, list: 1, record: 0 });
    expect(empty.usage().questions).toBe(0);
  });

  it("AE12: a JSON list source of twelve product URLs compiles once and records twelve items", async () => {
    const helper = await startHelperServer({ "/products.json": { type: "application/json", body: JSON.stringify(productUrls()) } });
    try {
      const actor = makeActor(dir);
      const chooser = new RecordedChooser({ fixture: "compile/pharmacy-v1" });
      const raw = { startUrls: [`${helper.baseUrl}/products.json`], mode: "record", fields: F("name", "laboratory", "price", "stock"), description: "pharmacy product" };
      const summary = await runCrawl(fixtureInput(raw), makeDeps(dir, actor, chooser));
      expect(summary.status).toBe("succeeded");
      expect(summary.requests).toEqual({ compile: 1, list: 0, record: 12 });
      expect(summary.templates).toBe(1);
      expect(summary.items).toBe(12);
      const items = await datasetItems(actor);
      expect(items).toHaveLength(12);
      for (const item of items) {
        for (const name of ["name", "laboratory", "price", "stock"]) expect(item[name], name).not.toBeNull();
        expect(item.price).toMatch(/^\$ [\d.]+$/);
      }
      expect(new Set(items.map((i) => i._source)).size).toBe(12);
    } finally {
      await helper.close();
    }
  });

  it("two templates produce two compile requests and two stored scrapers", async () => {
    const actor = makeActor(dir);
    const chooser = new RoutingChooser([
      ["/demo/pharmacy-v1/", "compile/pharmacy-v1"],
      ["/fixtures/python-jobs", "crawler/python-jobs-record"],
    ]);
    const urls = [...productUrls(), `${server.baseUrl}/fixtures/python-jobs.html`];
    const raw = { startUrls: urls, mode: "record", fields: F("name", "laboratory", "price", "stock"), description: "pharmacy product" };
    const summary = await runCrawl(fixtureInput(raw), makeDeps(dir, actor, chooser));
    expect(summary.templates).toBe(2);
    expect(summary.requests.compile).toBe(2);
    expect(summary.requests.record).toBe(13);
    expect(summary.fieldsNotFound).toEqual(["laboratory", "price", "stock"]);
    const store = await ScraperStore.open({ actor });
    const fields = raw.fields.map((f) => f.name);
    let stored = 0;
    for (const templateKey of groupByTemplate(urls).keys()) {
      const doc = await store.get(cacheKey(templateKey, { description: raw.description, fields, profile: "store" }));
      if (doc) stored += 1;
    }
    expect(stored).toBe(2);
    expect(summary.items).toBe(13);
  }, 60_000);

  it("waits for hydrated compiled rows before declaring a cached list empty", async () => {
    const delayed = await startHelperServer({ "/jobs": { type: "text/html", body: `<h1>Jobs</h1><ul id="jobs"><li class="placeholder">Loading</li></ul><script>setTimeout(() => document.querySelector('#jobs').innerHTML = '<li class="result"><b>Python engineer</b></li>', 900)</script>` } });
    try {
      const actor = makeActor(dir);
      const startUrls = [`${delayed.baseUrl}/jobs`];
      const store = await ScraperStore.open({ actor });
      await store.put(seeded({
        ...keyFor(startUrls, { fields: ["title"], profile: "store" }),
        entry: { mode: "direct", url: startUrls[0]! },
        item: { anchorSelector: "li.result", span: 1 },
        fields: { title: { alternatives: [{ selector: "b", fingerprint: { samples: ["Python engineer"], shape: "text" } }] } },
      }));
      const chooser = new RecordedChooser({ fixture: "crawler/empty" });
      const summary = await runCrawl(fixtureInput({ startUrls, mode: "list", fields: F("title"), maxPages: 1 }), makeDeps(dir, actor, chooser));
      expect(summary.status).toBe("succeeded");
      expect(summary.cacheHit).toBe(true);
      expect(summary.items).toBe(1);
      expect((await datasetItems(actor))[0]).toMatchObject({ title: "Python engineer" });
      expect(chooser.usage().questions).toBe(0);
    } finally { await delayed.close(); }
  }, 20_000);

  it("trace mode replays the trace once per session and start URL, and paginates in-page", async () => {
    const actor = makeActor(dir);
    // two start URLs of one template, both the search form: each gets its own replay (R14)
    const startUrls = [`${server.baseUrl}/fixtures/search-form.html`, `${server.baseUrl}/fixtures/search-form.html?src=2`];
    const key = keyFor(startUrls, { fields: ["title", "company"], profile: "store" });
    const trace: TraceStep[] = [
      { op: "type", text: "python", alternatives: [{ role: "searchbox", name: "Search jobs", exact: true }] },
      {
        op: "click",
        alternatives: [{ role: "button", name: "Search", exact: true }],
        target: { form: { method: "get", action: "/fixtures/results.html" } },
        expect: { role: "heading", name: "Results for python" },
      },
    ];
    const store = await ScraperStore.open({ actor });
    await store.put(
      seeded({
        ...key,
        entry: { mode: "trace", url: startUrls[0]! },
        trace,
        item: { anchorSelector: "ul.results > li.result", span: 1 },
        fields: {
          title: { alternatives: [{ selector: "a", fingerprint: { samples: ["python role 1"], shape: "text" } }] },
          company: { alternatives: [{ selector: "span.company", fingerprint: { samples: ["Company 1"], shape: "text" } }] },
        },
      }),
    );
    const chooser = new RecordedChooser({ fixture: "crawler/empty" });
    const summary = await runCrawl(fixtureInput({ startUrls, mode: "list", fields: F("title", "company") }), makeDeps(dir, actor, chooser));
    expect(summary.status).toBe("succeeded");
    expect(summary.cacheHit).toBe(true);
    expect(summary.traceReplays).toBe(2);
    expect(summary.requests).toEqual({ compile: 0, list: 2, record: 0 });
    expect(summary.pages).toBe(2);
    expect(summary.items).toBe(12);
    const items = await datasetItems(actor);
    expect(items.filter((i) => i._source === `${server.baseUrl}/fixtures/results.html?q=python`)).toHaveLength(12);
    // Two sessions replay concurrently, so their rows interleave in whichever order
    // the pages finish (CI saw role 2 first, 2026-09-24). What the trace owes is each
    // session's full page: every role once per session, in-page pagination included.
    const titles = items.map((i) => i.title).sort();
    const perSession = Array.from({ length: 6 }, (_, n) => `python role ${n + 1}`);
    expect(titles).toEqual([...perSession, ...perSession].sort());
    expect(items.filter((i) => i.title === "python role 1").every((i) => i.company === "Company 1")).toBe(true);
  });

  it("direct entry after a goal: the list request opens the compiled entry URL (the navigated listing), not the start URL", async () => {
    const actor = makeActor(dir);
    const startUrls = [`${server.baseUrl}/fixtures/search-form.html`];
    const listing = `${server.baseUrl}/fixtures/results.html?q=python`;
    const goal = "search for python jobs";
    const key = keyFor(startUrls, { goal, fields: ["title", "company"], profile: "store" });
    const store = await ScraperStore.open({ actor });
    await store.put(
      seeded({
        ...key,
        entry: { mode: "direct", url: listing },
        trace: [
          { op: "type", text: "python", alternatives: [{ role: "searchbox", name: "Search jobs", exact: true }] },
          { op: "click", alternatives: [{ role: "button", name: "Search", exact: true }], target: { form: { method: "get", action: "/fixtures/results.html" } } },
        ],
        item: { anchorSelector: "ul.results > li.result", span: 1 },
        fields: {
          title: { alternatives: [{ selector: "a", fingerprint: { samples: ["python role 1"], shape: "text" } }] },
          company: { alternatives: [{ selector: "span.company", fingerprint: { samples: ["Company 1"], shape: "text" } }] },
        },
      }),
    );
    const chooser = new RecordedChooser({ fixture: "crawler/empty" });
    const summary = await runCrawl(fixtureInput({ startUrls, goal, mode: "list", fields: F("title", "company") }), makeDeps(dir, actor, chooser));
    expect(summary.status).toBe("succeeded");
    expect(summary.cacheHit).toBe(true);
    expect(summary.traceReplays).toBe(0);
    expect(summary.requests).toEqual({ compile: 0, list: 1, record: 0 });
    expect(summary.items).toBe(6);
    const items = await datasetItems(actor);
    expect(items.map((i) => i._source)).toEqual(Array<string>(6).fill(listing));
    expect(items[0]).toMatchObject({ title: "python role 1", company: "Company 1" });
    expect(chooser.usage().questions).toBe(0);
  });

  it("AE11: a cached click whose recorded href is off-domain is refused and the run ends blocked_no_progress", async () => {
    const actor = makeActor(dir);
    const startUrls = [`${server.baseUrl}/fixtures/search-form.html`];
    const key = keyFor(startUrls, { fields: ["title"], profile: "store" });
    const store = await ScraperStore.open({ actor });
    await store.put(
      seeded({
        ...key,
        entry: { mode: "trace", url: startUrls[0]! },
        trace: [{ op: "click", alternatives: [{ role: "link", name: "Browse all jobs", exact: true }], target: { href: "http://evil.example/" } }],
        item: { anchorSelector: "ul.jobs > li.job", span: 1 },
        fields: { title: { alternatives: [{ selector: "h2", fingerprint: { samples: ["x"], shape: "text" } }] } },
      }),
    );
    const summary = await runCrawl(fixtureInput({ startUrls, mode: "list", fields: F("title") }), makeDeps(dir, actor, new RecordedChooser({ fixture: "crawler/empty" })));
    expect(summary.status).toBe("blocked_no_progress");
    expect(summary.message).toMatch(/evil\.example/);
    expect(summary.items).toBe(0);
    expect(summary.traceReplays).toBe(1);
  });

  // A single blocked subresource is a strict subset of the concurrency test
  // below, which serves the same helper page with the same blocked <img> on two
  // requests and asserts blockedRequests, the extracted heading, and that both
  // navigations happened behind an installed guard.

  it("two requests that open concurrently on one context both navigate behind the route guard (R26)", async () => {
    const blockedImg = `<img src="http://127.0.0.1:9/x.png" alt="">`;
    const helper = await startHelperServer({
      "/tools-1.html": { type: "text/html; charset=utf-8", body: `<!doctype html><title>One</title><h1>Internal tools one</h1>${blockedImg}` },
      "/tools-2.html": { type: "text/html; charset=utf-8", body: `<!doctype html><title>Two</title><h1>Internal tools two</h1>${blockedImg}` },
    });
    // the prototypes every crawler page and context share, for the spies below
    const probe = await chromium.launch();
    const probeContext = await probe.newContext();
    const contextProto = Object.getPrototypeOf(probeContext) as BrowserContext;
    const pageProto = Object.getPrototypeOf(await probeContext.newPage()) as Page;
    await probe.close();
    const guarded = new WeakSet<BrowserContext>();
    const gotos: Array<{ url: string; guarded: boolean }> = [];
    const originalRoute = contextProto.route;
    const routeSpy = vi.spyOn(contextProto, "route").mockImplementation(async function (this: BrowserContext, ...args: Parameters<BrowserContext["route"]>) {
      // a slow guard install: the second request must wait for it instead of navigating past it
      await new Promise((resolve) => setTimeout(resolve, 500));
      // playwright 1.60's `context.route()` resolves to a Disposable (`using`
      // support). Returning it keeps the spy a faithful stand-in; swallowing it
      // made the mock's type `Promise<void>`, which no typecheck ever read.
      const disposable = await originalRoute.apply(this, args);
      guarded.add(this);
      return disposable;
    });
    const originalGoto = pageProto.goto;
    const gotoSpy = vi.spyOn(pageProto, "goto").mockImplementation(function (this: Page, ...args: Parameters<Page["goto"]>) {
      gotos.push({ url: args[0], guarded: guarded.has(this.context()) });
      return originalGoto.apply(this, args);
    });
    try {
      const actor = makeActor(dir);
      const startUrls = [`${helper.baseUrl}/tools-1.html`, `${helper.baseUrl}/tools-2.html`];
      const key = keyFor(startUrls, { fields: ["heading"], profile: "store" });
      const store = await ScraperStore.open({ actor });
      await store.put(
        seeded({
          ...key,
          mode: "record",
          entry: { mode: "direct", url: startUrls[0]! },
          fields: { heading: { alternatives: [{ selector: "h1", fingerprint: { samples: ["Internal tools"], shape: "text" } }] } },
        }),
      );
      const summary = await runCrawl(
        fixtureInput({ startUrls, mode: "record", fields: F("heading") }),
        makeDeps(dir, actor, new RecordedChooser({ fixture: "crawler/empty" }), { maxConcurrency: 2, minConcurrency: 2 }),
      );
      expect(summary.status).toBe("succeeded");
      expect(summary.items).toBe(2);
      const crawled = gotos.filter((g) => g.url.startsWith(helper.baseUrl));
      expect(crawled).toHaveLength(2);
      expect(crawled.filter((g) => g.guarded)).toHaveLength(2);
      expect(summary.blockedRequests).toBe(2);
    } finally {
      routeSpy.mockRestore();
      gotoSpy.mockRestore();
      await helper.close();
    }
  }, 60_000);

  it("the summary's echoed input masks the credentials of a proxy URL as well as the secrets (R39)", async () => {
    const actor = makeActor(dir);
    const store = await ScraperStore.open({ actor });
    const loginUrls = [`${server.baseUrl}/login/`];
    const key = keyFor(loginUrls, { fields: ["order"], profile: "local" });
    await store.put(
      seeded({
        ...key,
        profile: "local",
        entry: { mode: "trace", url: loginUrls[0]! },
        trace: [{ op: "type", secret: "password", alternatives: [{ role: "textbox", name: "Password", exact: true }] }],
        item: { anchorSelector: "li.order", span: 1 },
        fields: { order: { alternatives: [{ selector: "a", fingerprint: { samples: ["Order #1001"], shape: "text" } }] } },
      }),
    );
    const proxyUrls = ["http://proxy-user:hunter2-proxy@127.0.0.1:1", "http://127.0.0.1:2"];
    const summary = await runCrawl(
      fixtureInput({ startUrls: loginUrls, mode: "list", fields: F("order"), profile: "local", proxy: { proxyUrls } }),
      makeDeps(dir, actor, new RecordedChooser({ fixture: "crawler/empty" }), { storageDir: mkdtempSync(join(dir, "proxy-")), env: {} }),
    );
    expect(summary.status).toBe("blocked_login_required");
    expect(summary.input?.proxy?.proxyUrls).toHaveLength(2);
    expect(summary.input?.proxy?.proxyUrls?.[0]).not.toContain("hunter2-proxy");
    expect(summary.input?.proxy?.proxyUrls?.[0]).not.toContain("proxy-user");
    expect(summary.input?.proxy?.proxyUrls?.[0]).toMatch(/^http:\/\/.*127\.0\.0\.1:1\/?$/);
    expect(summary.input?.proxy?.proxyUrls?.[1]).toBe("http://127.0.0.1:2");
    expect(JSON.stringify(summary)).not.toContain("hunter2-proxy");
  });

  it("a login trace's start page is judged after the trace: a private page answering 404 before login is not a dead URL", async () => {
    const actor = makeActor(dir);
    const store = await ScraperStore.open({ actor });
    const loginUrls = [`${server.baseUrl}/login/private.html`];
    const key = keyFor(loginUrls, { fields: ["order", "total"], profile: "local" });
    await store.put(
      seeded({
        ...key,
        profile: "local",
        entry: { mode: "trace", url: `${server.baseUrl}/login/` },
        trace: [
          { op: "type", text: "max@example.com", alternatives: [{ role: "textbox", name: "Email", exact: true }] },
          { op: "type", secret: "password", alternatives: [{ role: "textbox", name: "Password", exact: true }] },
          { op: "click", alternatives: [{ role: "button", name: "Log in", exact: true }], target: { form: { method: "post", action: "/login" } }, expect: { role: "heading", name: "Orders" } },
        ],
        item: { anchorSelector: "ul.orders > li.order", span: 1 },
        fields: {
          order: { alternatives: [{ selector: "a", fingerprint: { samples: ["Order #1001"], shape: "text" } }] },
          total: { alternatives: [{ selector: "span.total", fingerprint: { samples: ["$ 45.990"], shape: "money" } }] },
        },
      }),
    );
    const summary = await runCrawl(
      fixtureInput({ startUrls: loginUrls, mode: "list", fields: F("order", "total"), profile: "local", settleMs: 1_000 }),
      makeDeps(dir, actor, new RecordedChooser({ fixture: "crawler/empty" }), { storageDir: mkdtempSync(join(dir, "private-login-")), env: { NAVVI_SECRET_PASSWORD: "hunter2-secret" } }),
    );
    expect(summary.deadPages).toBeUndefined();
    expect(summary.traceReplays).toBe(1);
    expect(summary.status).toBe("succeeded");
    expect(summary.items).toBe(5);
  }, 60_000);

  it("a login trace under local keeps its cookie in the profile for the next run, and freshProfile discards it", async () => {
    const actor = makeActor(dir);
    const store = await ScraperStore.open({ actor });
    const loginUrls = [`${server.baseUrl}/login/`];
    const loginKey = keyFor(loginUrls, { fields: ["order", "total"], profile: "local" });
    await store.put(
      seeded({
        ...loginKey,
        profile: "local",
        entry: { mode: "trace", url: loginUrls[0]! },
        trace: [
          { op: "type", text: "max@example.com", alternatives: [{ role: "textbox", name: "Email", exact: true }] },
          { op: "type", secret: "password", alternatives: [{ role: "textbox", name: "Password", exact: true }] },
          { op: "click", alternatives: [{ role: "button", name: "Log in", exact: true }], target: { form: { method: "post", action: "/login" } }, expect: { role: "heading", name: "Orders" } },
        ],
        item: { anchorSelector: "ul.orders > li.order", span: 1 },
        fields: {
          order: { alternatives: [{ selector: "a", fingerprint: { samples: ["Order #1001"], shape: "text" } }] },
          total: { alternatives: [{ selector: "span.total", fingerprint: { samples: ["$ 45.990"], shape: "money" } }] },
        },
      }),
    );
    const accountUrls = [`${server.baseUrl}/login/account.html`];
    const accountKey = keyFor(accountUrls, { fields: ["who"], profile: "local" });
    await store.put(
      seeded({
        ...accountKey,
        profile: "local",
        mode: "record",
        entry: { mode: "direct", url: accountUrls[0]! },
        fields: { who: { alternatives: [{ selector: "#who", fingerprint: { samples: ["customer"], shape: "text" } }] } },
      }),
    );

    const logs: string[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      consoleSpies.push(vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(" "))));
    }
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      logs.push(String(chunk));
      return true;
    });
    consoleSpies.push(stderr);

    const chooser = new RecordedChooser({ fixture: "crawler/empty" });
    const one = await runCrawl(fixtureInput({ startUrls: loginUrls, mode: "list", fields: F("order", "total"), profile: "local" }), makeDeps(dir, actor, chooser, { env: { NAVVI_SECRET_PASSWORD: "hunter2-secret" } }));
    expect(one.status).toBe("succeeded");
    expect(one.items).toBe(5);
    expect(one.traceReplays).toBe(1);
    expect(existsSync(join(dir, "st", "profiles", "127.0.0.1", "local"))).toBe(true);

    const two = await runCrawl(fixtureInput({ startUrls: accountUrls, mode: "record", fields: F("who"), profile: "local", secrets: { password: "hunter2-input" } }), makeDeps(dir, actor, chooser));
    expect(two.status).toBe("succeeded");
    expect(two.input?.secrets).toEqual({ password: "[secret]" });
    const afterTwo = await datasetItems(actor);
    expect(afterTwo.at(-1)).toMatchObject({ who: "customer", _source: accountUrls[0] });

    // A discarded profile means a logged-out page, which means `#who` reads
    // nothing, which means the run asks to heal it. That was always true and
    // was never visible: the `crawler/empty` fixture refuses every question,
    // and until 2026-09-23 the refusal was swallowed inside `heal`. A healer
    // that declines keeps this test about the profile — the subject — and
    // leaves the run drifting for the reason the test names.
    const three = await runCrawl(
      fixtureInput({ startUrls: accountUrls, mode: "record", fields: F("who"), profile: "local", freshProfile: true }),
      makeDeps(dir, actor, chooser, { healer: async () => ({ healed: false, reason: "a logged-out page has nothing to bind" }) }),
    );
    expect(three.status).toBe("drift");
    expect(three.unhealed).toBe(1);
    expect((await datasetItems(actor)).at(-1)).toMatchObject({ who: null });

    // the capture saw the crawler's own log lines, so a leak would have shown up here
    expect(logs.some((l) => /PlaywrightCrawler|Final request statistics/.test(l))).toBe(true);
    expect(logs.some((l) => l.includes("hunter2"))).toBe(false);
    expect(JSON.stringify([one, two, three])).not.toContain("hunter2");
  }, 60_000);

  it("a missing secret ends the run before the browser opens, naming the placeholder", async () => {
    const actor = makeActor(dir);
    const store = await ScraperStore.open({ actor });
    const loginUrls = [`${server.baseUrl}/login/`];
    const key = keyFor(loginUrls, { fields: ["order"], profile: "local" });
    await store.put(
      seeded({
        ...key,
        profile: "local",
        entry: { mode: "trace", url: loginUrls[0]! },
        trace: [{ op: "type", secret: "password", alternatives: [{ role: "textbox", name: "Password", exact: true }] }],
        item: { anchorSelector: "li.order", span: 1 },
        fields: { order: { alternatives: [{ selector: "a", fingerprint: { samples: ["Order #1001"], shape: "text" } }] } },
      }),
    );
    const profiles = mkdtempSync(join(dir, "missing-"));
    const launchSpy = vi.spyOn(chromium, "launchPersistentContext");
    try {
      const summary = await runCrawl(fixtureInput({ startUrls: loginUrls, mode: "list", fields: F("order"), profile: "local" }), makeDeps(dir, actor, new RecordedChooser({ fixture: "crawler/empty" }), { storageDir: profiles, env: {} }));
      expect(summary.status).toBe("blocked_login_required");
      expect(summary.message).toMatch(/\{\{secret:password\}\}/);
      expect(summary.requests).toEqual({ compile: 0, list: 0, record: 0 });
      expect(launchSpy).not.toHaveBeenCalled();
      expect(existsSync(join(profiles, "profiles"))).toBe(false);
    } finally {
      launchSpy.mockRestore();
    }
  });

  // The Console's proxy editor emits the groups and the country; before
  // this the Zod input stripped them and `createProxyConfiguration()` was
  // called with nothing, so selecting RESIDENTIAL quietly got datacenter IPs.
  it("a run that selects Apify Proxy reaches createProxyConfiguration with the mapped groups and country, and still crawls", async () => {
    const helper = await startHelperServer({ "/tools-1.html": { type: "text/html; charset=utf-8", body: `<!doctype html><title>One</title><h1>Internal tools</h1>` } });
    const actor = makeActor(dir);
    const startUrls = [`${helper.baseUrl}/tools-1.html`];
    const key = keyFor(startUrls, { fields: ["heading"], profile: "store" });
    const store = await ScraperStore.open({ actor });
    await store.put(
      seeded({
        ...key,
        mode: "record",
        entry: { mode: "direct", url: startUrls[0]! },
        fields: { heading: { alternatives: [{ selector: "h1", fingerprint: { samples: ["Internal tools"], shape: "text" } }] } },
      }),
    );
    // The spy is on the real Apify `Actor`, so it records Apify's wider
    // `ProxyConfigurationOptions`, not navvi's narrower `CrawlProxyOptions`
    // (whose `proxyUrls` is `string[]` where Apify's admits nulls). The
    // assertion below is on the value, so recording the declared parameter
    // type is both honest and enough.
    const calls: Array<Parameters<typeof actor.createProxyConfiguration>[0]> = [];
    const spy = vi.spyOn(actor, "createProxyConfiguration").mockImplementation(async (options) => {
      calls.push(options);
      return undefined;
    });
    try {
      const proxy = { useApifyProxy: true, apifyProxyGroups: ["RESIDENTIAL"], apifyProxyCountry: "CL" };
      const summary = await runCrawl(fixtureInput({ startUrls, mode: "record", fields: F("heading"), proxy }), makeDeps(dir, actor, new RecordedChooser({ fixture: "crawler/empty" })));
      expect(summary.status).toBe("succeeded");
      expect(summary.items).toBe(1);
      expect(calls).toEqual([{ useApifyProxy: true, groups: ["RESIDENTIAL"], countryCode: "CL" }]);
      // nothing in an Apify Proxy selection is secret, so the summary echoes it whole
      expect(summary.input?.proxy).toEqual(proxy);
    } finally {
      spy.mockRestore();
      await helper.close();
    }
  });

  it("a run with no proxy never calls createProxyConfiguration", async () => {
    const helper = await startHelperServer({ "/tools-1.html": { type: "text/html; charset=utf-8", body: `<!doctype html><title>One</title><h1>Internal tools</h1>` } });
    const actor = makeActor(dir);
    const startUrls = [`${helper.baseUrl}/tools-1.html`];
    const key = keyFor(startUrls, { fields: ["heading"], profile: "store" });
    const store = await ScraperStore.open({ actor });
    await store.put(
      seeded({
        ...key,
        mode: "record",
        entry: { mode: "direct", url: startUrls[0]! },
        fields: { heading: { alternatives: [{ selector: "h1", fingerprint: { samples: ["Internal tools"], shape: "text" } }] } },
      }),
    );
    const spy = vi.spyOn(actor, "createProxyConfiguration");
    try {
      const summary = await runCrawl(fixtureInput({ startUrls, mode: "record", fields: F("heading"), proxy: { useApifyProxy: false } }), makeDeps(dir, actor, new RecordedChooser({ fixture: "crawler/empty" })));
      expect(summary.status).toBe("succeeded");
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      await helper.close();
    }
  });
});

/**
 * Apify Proxy's real options — the groups and the country the Console's
 * proxy editor emits — reach Crawlee, and a caller's own proxies stay a
 * separate, mutually exclusive path.
 */
describe("resolveProxy", () => {
  const anyConfig = () => new ProxyConfiguration({ proxyUrls: ["http://127.0.0.1:9"] });

  function spyActor(outcome: (() => ProxyConfiguration | undefined) | Error = anyConfig): { actor: Pick<CrawlActor, "createProxyConfiguration">; calls: Array<CrawlProxyOptions | undefined> } {
    const calls: Array<CrawlProxyOptions | undefined> = [];
    return {
      calls,
      actor: {
        createProxyConfiguration: async (options) => {
          calls.push(options);
          if (outcome instanceof Error) throw outcome;
          return outcome();
        },
      },
    };
  }

  it("passes the Console's groups and country through verbatim, under the option names the SDK asks crawler code to use", async () => {
    const { actor, calls } = spyActor();
    const resolved = await resolveProxy({ useApifyProxy: true, apifyProxyGroups: ["RESIDENTIAL", "BUYPROXIES94952"], apifyProxyCountry: "CL" }, actor);
    expect(calls).toEqual([{ useApifyProxy: true, groups: ["RESIDENTIAL", "BUYPROXIES94952"], countryCode: "CL" }]);
    expect(resolved.proxyConfiguration).toBeInstanceOf(ProxyConfiguration);
    // Crawlee's ProxyConfiguration owns rotation: nothing is pinned into the browser launch as well.
    expect(resolved.launchProxyUrl).toBeUndefined();
  });

  it("asks for automatic selection when Apify Proxy carries no group, and invents no country", async () => {
    const { actor, calls } = spyActor();
    await resolveProxy({ useApifyProxy: true }, actor);
    expect(calls).toEqual([{ useApifyProxy: true }]);
    expect(proxyOptionsFor({ useApifyProxy: true, apifyProxyGroups: [] })).toEqual({ useApifyProxy: true });
  });

  it("does not call createProxyConfiguration at all when Apify Proxy is off", async () => {
    const { actor, calls } = spyActor();
    expect(await resolveProxy({ useApifyProxy: false }, actor)).toEqual({});
    expect(await resolveProxy(undefined, actor)).toEqual({});
    expect(await resolveProxy({}, actor)).toEqual({});
    expect(calls).toEqual([]);
    expect(proxyOptionsFor({ useApifyProxy: false })).toBeUndefined();
  });

  it("rotates a caller's own proxy URLs through Crawlee, and pins the first one at launch when the actor has no factory", async () => {
    const own = ["http://proxy-user:hunter2-proxy@127.0.0.1:1", "http://127.0.0.1:2"];
    const { actor, calls } = spyActor();
    const resolved = await resolveProxy({ useApifyProxy: false, proxyUrls: own }, actor);
    expect(calls).toEqual([{ useApifyProxy: false, proxyUrls: own }]);
    expect(resolved.proxyConfiguration).toBeInstanceOf(ProxyConfiguration);
    expect(resolved.launchProxyUrl).toBeUndefined();
    // a CrawlActor without the Apify SDK's factory (charging is optional too): the first URL goes to the browser launch
    expect(await resolveProxy({ proxyUrls: own }, {})).toEqual({ launchProxyUrl: own[0] });
    expect(await resolveProxy({ proxyUrls: [] }, {})).toEqual({});
  });

  it("names the requested groups and country when Apify Proxy refuses them", async () => {
    const { actor } = spyActor(new Error("You do not have access to proxy group"));
    const error = await resolveProxy({ useApifyProxy: true, apifyProxyGroups: ["RESIDENTIAL"], apifyProxyCountry: "CL" }, actor).then(
      () => null,
      (e: unknown) => e as NavviError,
    );
    expect(error).toBeInstanceOf(NavviError);
    expect(error?.status).toBe("configuration_error");
    expect(error?.message).toContain("proxy groups RESIDENTIAL");
    expect(error?.message).toContain("country CL");
    expect(error?.message).toContain("You do not have access to proxy group");
  });

  it("never lets a refused custom proxy URL put its password in the message (R39)", async () => {
    const own = ["http://proxy-user:hunter2-proxy@127.0.0.1:1"];
    const { actor } = spyActor(new Error(`bad proxy url ${own[0]} (hunter2-proxy)`));
    const error = await resolveProxy({ proxyUrls: own }, actor).then(
      () => null,
      (e: unknown) => e as NavviError,
    );
    expect(error?.status).toBe("configuration_error");
    expect(error?.message).not.toContain("hunter2-proxy");
    expect(error?.message).toContain("127.0.0.1:1");
  });
});

/**
 * U5 (R2, KTD1): the plain command's record-mode first compile runs the one
 * compile core -- declared, then payload, then a chooser question per field
 * still uncovered -- instead of putting every field to the chooser as a DOM
 * question.
 *
 * The first two tests are the characterization taken before the reroute: the
 * stored scraper's selectors, fingerprints and first row, as `compile()`
 * produced them on 2026-09-23, pinned so the core's tier 3 is shown to be the
 * same flow rather than a lookalike. The one difference the reroute makes to
 * those documents is `type: "text"` on each field -- the reconciliation's
 * inferred type, which coerces nothing.
 */
describe("the plain record compile runs the compile core (U5)", () => {
  /** Answers each `field.*` question by pattern and each `reading.*` question by pattern; keeps every question. */
  class PatternChooser {
    readonly name = "recorded" as const;
    readonly questions: import("../src/chooser/chooser.js").Question[] = [];
    constructor(private readonly patterns: Record<string, RegExp>) {}
    async ask(batch: import("../src/chooser/chooser.js").Question[]): Promise<import("../src/chooser/chooser.js").Answer[]> {
      this.questions.push(...batch);
      return batch.map((question) => {
        const pattern = this.patterns[question.id.replace(/^(field|reading)\./, "").replace(/\.retry$/, "")];
        const index = pattern === undefined ? -1 : (question.options ?? []).findIndex((option) => pattern.test(option));
        return { id: question.id, index: index < 0 ? null : index };
      });
    }
    usage(): import("../src/chooser/chooser.js").ChooserUsage {
      return { chooser: this.name, questions: this.questions.length, textQuestions: 0, batches: 1, inputTokens: 0, outputTokens: 0, waitMs: 0, costUsd: 0, zeroDataRetention: "not_applicable" };
    }
  }

  const port = (value: unknown): unknown => JSON.parse(JSON.stringify(value).split(server.baseUrl).join("{{base}}"));

  async function storedFor(actor: ReturnType<typeof makeActor>, urls: string[], input: { description: string; fields: string[] }): Promise<CompiledScraper | null> {
    const store = await ScraperStore.open({ actor });
    return store.get(keyFor(urls, { ...input, profile: "store" }).cacheKey);
  }

  it("pharmacy (characterization): the same selectors, fingerprints and rows as compile() gave, and a replay asks nothing", async () => {
    const actor = makeActor(dir);
    const urls = ["amoxicilina-500-mg", "atorvastatina-20-mg", "clotrimazol-crema", "ibuprofeno-400-mg"].map((slug) => `${server.baseUrl}/demo/pharmacy-v1/producto/${slug}.html`);
    const raw = { startUrls: urls, mode: "record", fields: F("name", "laboratory", "price", "stock"), description: "pharmacy product" };
    const chooser = new RecordedChooser({ fixture: "compile/pharmacy-v1" });
    const summary = await runCrawl(fixtureInput(raw), makeDeps(dir, actor, chooser));
    expect(summary.status).toBe("succeeded");
    expect(summary.items).toBe(4);
    expect(summary.chooser?.questions).toBe(4);
    expect(summary.fieldsNotFound).toEqual([]);

    const stored = await storedFor(actor, urls, { description: raw.description, fields: raw.fields.map((f) => f.name) });
    const text = (samples: string[], shape = "text") => ({ fingerprint: { samples, shape } });
    expect(stored?.fields).toEqual({
      name: { type: "text", alternatives: [{ selector: "h1.producto-nombre", ...text(["Amoxicilina 500 mg x 21 cápsulas", "Atorvastatina 20 mg x 30 comprimidos", "Clotrimazol 1% crema 20 g"]) }] },
      laboratory: { type: "text", alternatives: [{ selector: "p.producto-laboratorio > span.valor", ...text(["Bagó", "Abbott", "Bayer"]) }] },
      price: { type: "text", alternatives: [{ selector: "div.producto-precio > span.precio", ...text(["$ 6.990", "$ 12.990", "$ 5.290"], "money") }] },
      stock: { type: "text", alternatives: [{ selector: "span.stock", ...text(["Disponible", "Disponible", "Disponible"]) }] },
    });
    expect(stored?.chooser).toBe("agent");
    expect(stored?.entry).toEqual({ mode: "direct", url: urls[0] });
    const rows = await datasetItems(actor);
    expect(rows.find((row) => row._source === urls[0])).toEqual({ name: "Amoxicilina 500 mg x 21 cápsulas", laboratory: "Bagó", price: "$ 6.990", stock: "Disponible", _source: urls[0], _startUrl: urls[0] });

    const empty = new RecordedChooser({ fixture: "crawler/empty" });
    const again = await runCrawl(fixtureInput(raw), makeDeps(dir, actor, empty));
    expect(again.cacheHit).toBe(true);
    expect(again.items).toBe(4);
    expect(empty.usage().questions).toBe(0);
  }, 60_000);

  it("books (characterization): a page that declares nothing binds every field at tier 3 to the selectors it always did", async () => {
    const actor = makeActor(dir);
    const urls = ["books-1", "books-2", "books-3"].map((name) => `${server.baseUrl}/fixtures/template/${name}.html`);
    const raw = { startUrls: urls, mode: "record", fields: F("title", "price", "availability"), description: "book" };
    const chooser = new PatternChooser({ title: /^[^=]*h1 = /, price: /price_color/, availability: /availability/ });
    const summary = await runCrawl(fixtureInput(raw), makeDeps(dir, actor, chooser));
    expect(summary.status).toBe("succeeded");
    expect(chooser.questions.map((question) => question.id)).toEqual(["field.title", "field.price", "field.availability"]);

    const stored = await storedFor(actor, urls, { description: raw.description, fields: raw.fields.map((f) => f.name) });
    expect(Object.fromEntries(Object.entries(stored!.fields).map(([name, field]) => [name, field.alternatives.map((alt) => alt.selector)]))).toEqual({
      title: ["h1"],
      price: ["p.price_color"],
      availability: ["p.instock.availability"],
    });
    expect(stored!.fields.price!.alternatives[0]!.fingerprint).toEqual({ samples: ["£51.77", "£23.88", "£37.59"], shape: "money" });
    expect(port(await datasetItems(actor))).toContainEqual({ title: "A Quiet Lighthouse", price: "£51.77", availability: "In stock (22 available)", _source: "{{base}}/fixtures/template/books-1.html", _startUrl: "{{base}}/fixtures/template/books-1.html" });

    const replay = new PatternChooser({});
    const again = await runCrawl(fixtureInput(raw), makeDeps(dir, actor, replay));
    expect(again.cacheHit).toBe(true);
    expect(again.items).toBe(3);
    expect(replay.questions).toEqual([]);
  }, 60_000);

  it("a record page with JSON-LD binds from tier 1: no DOM question is asked", async () => {
    const pages = ["analgesico", "antiacido", "antialergico"];
    const routes = Object.fromEntries(pages.map((name) => [`/p/${name}.html`, { type: "text/html", body: readFileSync(join(import.meta.dirname, "fixtures", "make", `${name}.html`), "utf8") }]));
    const helper = await startHelperServer(routes);
    try {
      const actor = makeActor(dir);
      const urls = pages.map((name) => `${helper.baseUrl}/p/${name}.html`);
      const raw = { startUrls: urls, mode: "record", fields: F("productName", "sku"), description: "pharmacy product" };
      const chooser = new PatternChooser({});
      const summary = await runCrawl(fixtureInput(raw), makeDeps(dir, actor, chooser));
      expect(summary.status, summary.message).toBe("succeeded");
      expect(chooser.questions.filter((question) => question.id.startsWith("field.")).map((question) => question.id)).toEqual([]);
      expect(summary.items).toBe(3);

      const store = await ScraperStore.open({ actor });
      const stored = await store.get(keyFor(urls, { description: raw.description, fields: ["productName", "sku"], profile: "store" }).cacheKey);
      expect(stored!.fields.productName!.alternatives[0]!.source).toBe("json-ld");
      const rows = await datasetItems(actor);
      expect(rows.find((row) => String(row._source).endsWith("analgesico.html"))).toMatchObject({ productName: "Ejemplo Analgesico 500 mg 16 Comprimidos", sku: "900101" });
    } finally {
      await helper.close();
    }
  }, 60_000);

  it("an open ambiguity on the plain path is one chooser question, and its answer binds", async () => {
    const helper = await startHelperServer(payloadRoutes());
    try {
      const actor = makeActor(dir);
      const urls = PAYLOAD_IDS.map((id) => `${helper.baseUrl}/p/${id}`);
      const raw = { startUrls: urls, mode: "record", fields: [{ name: "productName", type: "text" }], description: "product" };
      const chooser = new PatternChooser({ productName: /productData\.seo\.metaTitle/ });
      const summary = await runCrawl(fixtureInput(raw), makeDeps(dir, actor, chooser));
      expect(summary.status, summary.message).toBe("succeeded");
      // Tier 2 bound the name from the payload, and the one thing asked was which of its competing readings it is: no DOM question.
      expect(chooser.questions.map((question) => question.id)).toEqual(["reading.productName"]);
      expect(chooser.questions[0]!.options!.length).toBeGreaterThan(1);
      const rows = await datasetItems(actor);
      expect(rows.map((row) => row.productName).sort()).toEqual(["Ejemplo Comprimidos", "Otro Jarabe"]);
    } finally {
      await helper.close();
    }
  }, 60_000);
});
