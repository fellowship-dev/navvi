import http from "node:http";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { browserPins } from "../bin/cli.js";
import { defaultBrowser } from "../src/input/schema.js";
import { endpointName, webRtcNotHeld, withoutAddressDetails } from "../src/mcp/attach.js";
import { DriverError, type PageCapture, type PageDriver } from "../src/mcp/driver.js";
import { CANARY_TITLE, PROBE_TEXT, PROBE_URL, startGateway, type Gateway } from "../src/mcp/gateway.js";
import { parseGrant } from "../src/mcp/grant.js";
import { builtInProviders, launchRequest, runMcp } from "../src/mcp/index.js";
import { localProcess } from "../src/mcp/local-process.js";
import type { NavigateResult } from "../src/mcp/navigator.js";
import { probe } from "../src/mcp/probe.js";
import { chooseProvider, ProviderError, sessionOf, type Provider } from "../src/mcp/provider.js";
import { cli, connectTestRemote, deadOrigin, FALLBACK_SEEN, html, listen, madeUpPages, startRemoteChromium, TEST_REMOTE, testRemote, type RemoteChromium, type Site } from "./mcp-helpers.js";

/**
 * The provider contract of `docs/providers.md`, from the outside: naming a
 * provider, the attach seam on a Chromium this file starts by itself, the close
 * receipt, and what the probe reports for the two providers there are.
 *
 * As in `mcp.test.ts`, a second server stands for every origin that was not
 * granted, and what reaches it has to stay at nothing.
 */

const navigateWith = (client: Client) => async (args: Record<string, string>): Promise<NavigateResult> => {
  const result = await client.callTool({ name: "navigate", arguments: args });
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  return result.structuredContent as unknown as NavigateResult;
};

// ------------------------------------------------------ naming a provider

describe("naming a provider", () => {
  const local = localProcess(browserPins());
  const remote = testRemote("http://127.0.0.1:9");

  it("has two built-in providers, and neither is a default", () => {
    expect(builtInProviders(browserPins()).map((provider) => provider.name)).toEqual(["local-process", "pylot"]);
    expect(() => chooseProvider(undefined, [local])).toThrow(/needs --provider; there is no default provider \(available: local-process\)/);
    expect(() => chooseProvider("  ", [local])).toThrow(ProviderError);
  });

  it("returns the provider that was named and no other", () => {
    expect(chooseProvider("local-process", [local, remote])).toEqual({ provider: local, account: null });
    expect(chooseProvider("test-remote:fixture", [local, remote])).toEqual({ provider: remote, account: "fixture" });
  });

  it("refuses a provider it does not have, without trying another", () => {
    expect(() => chooseProvider("cloudflare:main", [local])).toThrow(/"cloudflare" is not a provider this navvi has \(available: local-process\); no other provider was tried/);
  });

  it("wants the account written out where there is one, and none where there is none", () => {
    expect(() => chooseProvider("test-remote", [local, remote])).toThrow(/no default account; write --provider test-remote:<account>/);
    expect(() => chooseProvider("test-remote:", [local, remote])).toThrow(/no default account/);
    expect(() => chooseProvider("local-process:me", [local, remote])).toThrow(/takes no account/);
  });

  it.each([
    ["no provider", ["mcp", "--allow-origin", "https://example.com"], /needs --provider; there is no default provider/],
    ["a provider it does not have", ["mcp", "--provider", "cloudflare:main", "--allow-origin", "https://example.com"], /is not a provider this navvi has/],
    ["the test fixture", ["mcp", "--provider", "test-remote:fixture", "--allow-origin", "https://example.com"], /is not a provider this navvi has/],
    ["an account for local-process", ["mcp", "--provider", "local-process:me", "--allow-origin", "https://example.com"], /takes no account/],
    ["two providers", ["mcp", "--provider", "local-process", "--provider", "local-process", "--allow-origin", "https://example.com"], /--provider was given twice/],
    ["a provider with no value", ["mcp", "--allow-origin", "https://example.com", "--provider"], /--provider needs a value/],
  ])("the command refuses %s with exit 2, before anything starts", async (_what, argv, message) => {
    const result = await cli(argv);
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(message);
    expect(result.stdout).toBe("");
  });

  it("does not change the browser for a provider that cannot give the one that was asked for", async () => {
    const streams = { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr };
    const asked = { allowOrigins: ["https://example.com"], allowPrivateHosts: [], headed: false, version: "0", pins: browserPins(), providers: [remote], provider: "test-remote:fixture", ...streams };
    await expect(runMcp({ ...asked, browser: "camoufox" })).rejects.toThrow(/cannot give camoufox \(it gives chromium\).*The browser was not changed for you/);
  });
});

// ------------------------------------------------------ the close receipt

describe("the close receipt", () => {
  const driver = (close: PageDriver["close"]): PageDriver => ({ browser: "chromium", name: "playwright", read: async () => ({ url: "", status: null, title: "", text: "", links: [], requests: [] }), close });
  const facts = { id: "s-1", provider: "p", account: "a", endpoint: null, expiry: { idleMs: null, leaseMs: null } };

  it("says who ended the session, why and when, and what the driver said became of the browser", async () => {
    const before = Date.now();
    const receipt = await sessionOf({ ...facts, starting: Promise.resolve(driver(async () => "left running")) }).close({ by: "provider", reason: "the lease was over" });
    expect(receipt).toEqual({ provider: "p", account: "a", session: "s-1", endedBy: "provider", reason: "the lease was over", closedAt: expect.any(String), browser: "left running" });
    expect(Date.parse(receipt.closedAt)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(receipt.closedAt)).toBeLessThanOrEqual(Date.now());
  });

  it("does not say a browser ended when the end could not be confirmed, or when none started", async () => {
    const failing = driver(async () => {
      throw new Error("the browser did not answer");
    });
    expect((await sessionOf({ ...facts, starting: Promise.resolve(failing) }).close({ by: "caller", reason: "r" })).browser).toBe("unknown");
    // A start that failed: the receipt repeats what the driver could confirm, and says unknown when it confirmed nothing.
    const fate = async (failure: Error) => (await sessionOf({ ...facts, starting: Promise.reject(failure) }).close({ by: "navvi", reason: "r" })).browser;
    expect(await fate(new DriverError("the browser is not downloaded", "never started"))).toBe("never started");
    expect(await fate(new DriverError("it started, did not show the gateway's page and was ended", "ended"))).toBe("ended");
    expect(await fate(new DriverError("it was not navvi's and was left as it was", "left running"))).toBe("left running");
    expect(await fate(new DriverError("nothing answered"))).toBe("unknown");
    expect(await fate(new Error("something else went wrong"))).toBe("unknown");
  });

  it("ends a session once: a second close answers with the first receipt", async () => {
    let closes = 0;
    const session = sessionOf({
      ...facts,
      starting: Promise.resolve(
        driver(async () => {
          closes += 1;
          return "ended";
        }),
      ),
    });
    const first = await session.close({ by: "caller", reason: "first" });
    expect(await session.close({ by: "navvi", reason: "second" })).toBe(first);
    expect(first).toMatchObject({ endedBy: "caller", reason: "first", browser: "ended" });
    expect(closes).toBe(1);
  });
});

// ------------------------------------------------ the gateway's own pages

/** One request through the gateway as a browser sends it to a proxy, or to the gateway's port as a path. */
function ask(gateway: Gateway, target: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string; cookie: string | undefined }> {
  const proxy = new URL(gateway.url);
  return new Promise((done, failed) => {
    const request = http.request({ host: proxy.hostname, port: proxy.port, method: "GET", path: target, headers: target.startsWith("http") ? { host: new URL(target).host, ...headers } : headers }, (answer) => {
      let body = "";
      answer.on("data", (chunk) => (body += chunk));
      answer.on("end", () => done({ status: answer.statusCode ?? 0, body, cookie: answer.headers["set-cookie"]?.[0] }));
    });
    request.on("error", failed);
    request.end();
  });
}

describe("the pages only the gateway serves", () => {
  let gateway: Gateway;
  beforeAll(async () => {
    gateway = await startGateway(parseGrant(["https://example.com"]));
  });
  afterAll(() => gateway.close());

  it("shows its loopback page to a browser that asks through it, and not to one that asks its port direct", async () => {
    const through = await ask(gateway, gateway.loopbackCanaryUrl);
    expect(through.status).toBe(200);
    expect(through.body).toContain(CANARY_TITLE);
    // A browser that sends loopback requests around its proxy asks the port for the path.
    const direct = await ask(gateway, new URL(gateway.loopbackCanaryUrl).pathname);
    expect(direct.status).toBe(400);
    expect(direct.body).toBe("");
  });

  it("stores the probe's marker as a cookie and shows the cookie a browser sends back", async () => {
    const stored = await ask(gateway, `${PROBE_URL}?set=marker-1`);
    expect(stored.cookie).toMatch(/^navvi-probe=marker-1; /);
    expect(stored.body).toContain(`${PROBE_TEXT}none`);
    expect((await ask(gateway, PROBE_URL, { cookie: "other=1; navvi-probe=marker-1" })).body).toContain(`${PROBE_TEXT}marker-1`);
    // Nothing a page could write there becomes markup.
    const odd = await ask(gateway, `${PROBE_URL}?set=${encodeURIComponent("<b>")}`);
    expect(odd.cookie).toBeUndefined();
    expect((await ask(gateway, PROBE_URL, { cookie: "navvi-probe=<b>" })).body).toContain(`${PROBE_TEXT}none`);
  });
});

// --------------------------------------- a browser navvi did not launch

describe("what holds WebRTC to the proxy", () => {
  const held = "--webrtc-ip-handling-policy=disable_non_proxied_udp --force-webrtc-ip-handling-policy";
  it("is read from the command line the browser reports", () => {
    expect(webRtcNotHeld(`/opt/chrome --headless=new ${held} about:blank`)).toEqual([]);
    expect(webRtcNotHeld("/opt/chrome --headless=new about:blank")).toEqual(["--webrtc-ip-handling-policy=disable_non_proxied_udp", "--force-webrtc-ip-handling-policy"]);
    expect(webRtcNotHeld("/opt/chrome --webrtc-ip-handling-policy=disable_non_proxied_udp")).toEqual(["--force-webrtc-ip-handling-policy"]);
    // The last value of a switch is the one in force.
    expect(webRtcNotHeld(`/opt/chrome ${held} --webrtc-ip-handling-policy=default`)).toEqual(["--webrtc-ip-handling-policy=disable_non_proxied_udp"]);
    // A longer switch that starts the same way is not the switch.
    expect(webRtcNotHeld("/opt/chrome --webrtc-ip-handling-policy=disable_non_proxied_udp --force-webrtc-ip-handling-policy-off")).toEqual(["--force-webrtc-ip-handling-policy"]);
  });
});

describe("an endpoint in a message", () => {
  it("is cut to scheme, host and port, because its path or its query can carry a key", () => {
    expect(endpointName("wss://browser.example:9222/devtools/browser/abc?token=sekret")).toBe("wss://browser.example:9222");
    expect(endpointName("not a url")).toBe("an address that is not a URL");
    const message = 'connect failed: "ws://127.0.0.1:9222/devtools/browser/abc?token=sekret" (see https://browser.example/session/9f?key=sekret).';
    expect(withoutAddressDetails(message)).toBe('connect failed: "ws://127.0.0.1:9222" (see https://browser.example).');
  });
});

describe("a Chromium navvi did not launch, attached by its DevTools endpoint", () => {
  let outsider: Site;
  let site: Site;
  let remote: RemoteChromium;
  let client: Client;
  let stderr: () => string;
  let navigate: ReturnType<typeof navigateWith>;

  beforeAll(async () => {
    outsider = await listen((_req, res) => res.end("outside"));
    site = await listen(madeUpPages(() => outsider));
    remote = await startRemoteChromium();
    ({ client, stderr } = await connectTestRemote({ endpoint: remote.endpoint, origins: [site.origin] }));
    navigate = navigateWith(client);
  }, 120_000);

  afterAll(async () => {
    await client?.close();
    await remote?.stop();
    await site?.close();
    await outsider?.close();
  });

  it("reads a made-up page through the browser it was given", async () => {
    const page = await navigate({ operation: "read", url: `${site.origin}/` });
    expect(page, stderr()).toMatchObject({ outcome: "complete", source: `${site.origin}/`, status: 200, title: "Harbour Notes", browser: "chromium", driver: "playwright" });
    expect(page.text).toContain("The ferry leaves at seven.");
    expect(page.links!.map((link) => [link.text, link.url, link.granted])).toEqual([
      ["Tide table", `${site.origin}/tides`, true],
      ["Elsewhere", `${outsider.origin}/elsewhere`, false],
      ["Leaves", `${site.origin}/leaves`, true],
    ]);
    const followed = await navigate({ operation: "follow", ref: page.links![0]!.ref });
    expect(followed).toMatchObject({ outcome: "complete", title: "Tide table" });
  });

  it("holds the attached browser to the grant: by address, by link and by redirect", async () => {
    const byAddress = await navigate({ operation: "read", url: `${outsider.origin}/direct` });
    expect(byAddress).toMatchObject({ outcome: "denied", reason: `${outsider.origin} is not a granted origin` });
    const page = await navigate({ operation: "read", url: `${site.origin}/` });
    const away = page.links!.find((link) => link.text === "Elsewhere")!;
    expect(await navigate({ operation: "follow", ref: away.ref })).toMatchObject({ outcome: "denied" });
    const redirected = await navigate({ operation: "read", url: `${site.origin}/leaves` });
    expect(redirected).toMatchObject({ outcome: "denied", reason: expect.stringContaining(`${outsider.origin}, which is not a granted origin`) });
    expect(redirected.text).toBeUndefined();
    // Not one request reached the origin that was not granted.
    expect(outsider.seen).toEqual([]);
  });

  // One page per kind of request, so a kind the browser stopped reporting cannot hide behind another.
  it.each([
    ["a picture", "/sub-img", "Picture"],
    ["a frame", "/sub-frame", "Frame"],
    ["a fetch", "/sub-fetch", "Fetch"],
    ["a WebSocket", "/sub-ws", "Socket"],
    ["all four at once", "/embeds", "Borrowed parts"],
  ])("reads a page that asks the other origin for %s as partial, and nothing reaches that origin", async (_what, path, title) => {
    const page = await navigate({ operation: "read", url: `${site.origin}${path}` });
    expect(page).toMatchObject({ outcome: "partial", title, refused: [outsider.origin], granted: [site.origin] });
    expect(page.reason).toContain("outside the grant");
    expect(outsider.seen).toEqual([]);
  });

  it("answers a close with a receipt, and leaves the browser it does not own running", async () => {
    await navigate({ operation: "read", url: `${site.origin}/tides` });
    const before = Date.now();
    const closed = await navigate({ operation: "close" });
    expect(closed).toMatchObject({ outcome: "complete", source: `${site.origin}/tides` });
    expect(closed.receipt).toEqual({ provider: TEST_REMOTE, account: "fixture", session: expect.stringMatching(/^test-remote-[0-9a-f-]{36}$/), endedBy: "caller", reason: "the caller asked to close", closedAt: expect.any(String), browser: "left running" });
    expect(Date.parse(closed.receipt!.closedAt)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(closed.receipt!.closedAt)).toBeLessThanOrEqual(Date.now());
    // The process is there and answers on its DevTools port, with the tab it started with and none of navvi's.
    expect(remote.alive()).toBe(true);
    const tabs = (await (await fetch(`${remote.endpoint}/json/list`)).json()) as Array<{ type: string; url: string }>;
    expect(tabs.filter((tab) => tab.type === "page").map((tab) => tab.url)).toEqual(["about:blank"]);
    // And the next read attaches to it again.
    expect(await navigate({ operation: "read", url: `${site.origin}/tides` })).toMatchObject({ outcome: "complete", title: "Tide table" });
    expect(stderr()).not.toContain(FALLBACK_SEEN);
  });
});

describe("a provider that cannot be reached or cannot be held", () => {
  let site: Site;
  beforeAll(async () => {
    site = await listen((_req, res) => res.end(html("Here", "<p>Here.</p>")));
  });
  afterAll(() => site.close());

  it("fails the read when nothing answers at the endpoint, and starts no local browser in its place", async () => {
    const dead = await deadOrigin();
    // An endpoint as a hosted provider might give it, with a key in it.
    const endpoint = `${dead}/devtools/browser/abc?token=sekret`;
    const { client, stderr } = await connectTestRemote({ endpoint, origins: [site.origin] });
    try {
      const navigate = navigateWith(client);
      for (let read = 1; read <= 2; read++) {
        const page = await navigate({ operation: "read", url: `${site.origin}/` });
        expect(page).toMatchObject({ outcome: "blocked", source: `${site.origin}/` });
        expect(page.reason).toContain(`no browser answered at the DevTools endpoint ${dead}, and no other browser was started in its place`);
        expect(page.text).toBeUndefined();
        // navvi ended the session it could not use, and does not claim to know what became of a browser it never reached.
        expect(page.receipt).toMatchObject({ provider: TEST_REMOTE, account: "fixture", endedBy: "navvi", reason: page.reason, browser: "unknown" });
        // Nothing of the endpoint but its host and port is in the result or in what the server wrote.
        expect(JSON.stringify(page) + stderr()).not.toMatch(/sekret|devtools\/browser\/abc/);
      }
      // The server had a local-process to fall back to, and never asked it.
      expect(stderr()).not.toContain(FALLBACK_SEEN);
      expect(stderr()).toContain(`chromium from ${TEST_REMOTE}:fixture`);
      expect(site.seen).toEqual([]);
    } finally {
      await client.close();
    }
  }, 120_000);

  it("ends the session with a receipt when the browser it was reading through is gone, and asks for a new one", async () => {
    const remote = await startRemoteChromium();
    const { client, stderr } = await connectTestRemote({ endpoint: remote.endpoint, origins: [site.origin] });
    try {
      const navigate = navigateWith(client);
      expect(await navigate({ operation: "read", url: `${site.origin}/` })).toMatchObject({ outcome: "complete", title: "Here" });
      const served = site.seen.length;
      await remote.stop();
      // The browser is gone: this is not a page that did not load, it is a session that is over.
      const lost = await navigate({ operation: "read", url: `${site.origin}/` });
      expect(lost).toMatchObject({ outcome: "blocked" });
      expect(lost.reason).toContain("the browser was lost during the read");
      expect(lost.receipt).toMatchObject({ provider: TEST_REMOTE, endedBy: "navvi", reason: lost.reason, browser: "unknown" });
      // The next read does not use the dead session: it asks the provider again, and the receipt is another session's.
      const next = await navigate({ operation: "read", url: `${site.origin}/` });
      expect(next).toMatchObject({ outcome: "blocked" });
      expect(next.reason).toContain("no browser answered at the DevTools endpoint");
      expect(next.receipt?.session).toMatch(/^test-remote-/);
      expect(next.receipt?.session).not.toBe(lost.receipt?.session);
      expect(site.seen.length).toBe(served);
      expect(stderr()).not.toContain(FALLBACK_SEEN);
    } finally {
      await client.close();
      await remote.stop();
    }
  }, 120_000);

  it("ends the session with a receipt when the browser goes while a page that loaded is being read", async () => {
    const remote = await startRemoteChromium();
    let stopping: Promise<void> | undefined;
    // The page loads, and only then asks for an address whose answer is the end of the browser.
    const late = await listen((req, res) => {
      if (req.url === "/stop") return void (stopping ??= remote.stop());
      res.setHeader("content-type", "text/html");
      res.end(html("Late", `<p>Loaded.</p><script>addEventListener("load", () => setTimeout(() => fetch("/stop"), 50));</script>`));
    });
    const { client } = await connectTestRemote({ endpoint: remote.endpoint, origins: [late.origin] });
    try {
      const navigate = navigateWith(client);
      const lost = await navigate({ operation: "read", url: `${late.origin}/` });
      expect(late.seen).toContain("GET /stop");
      expect(lost).toMatchObject({ outcome: "blocked" });
      expect(lost.reason).toContain("the browser was lost during the read");
      expect(lost.receipt).toMatchObject({ provider: TEST_REMOTE, endedBy: "navvi", reason: lost.reason, browser: "unknown" });
      const next = await navigate({ operation: "read", url: `${late.origin}/` });
      expect(next.reason).toContain("no browser answered at the DevTools endpoint");
      expect(next.receipt?.session).toMatch(/^test-remote-/);
      expect(next.receipt?.session).not.toBe(lost.receipt?.session);
    } finally {
      await client.close();
      await stopping;
      await remote.stop();
      await late.close();
    }
  }, 120_000);

  it("does not attach to a browser that was started without the switches that hold WebRTC", async () => {
    const loose = await startRemoteChromium({ heldWebRtc: false });
    const served = site.seen.length;
    const { client } = await connectTestRemote({ endpoint: loose.endpoint, origins: [site.origin] });
    try {
      const page = await navigateWith(client)({ operation: "read", url: `${site.origin}/` });
      expect(page).toMatchObject({ outcome: "blocked" });
      expect(page.reason).toContain("navvi did not attach to the browser");
      expect(page.reason).toContain("--webrtc-ip-handling-policy=disable_non_proxied_udp");
      expect(site.seen.length).toBe(served);
      // Refusing to attach is not ending the browser, and the receipt says so.
      expect(loose.alive()).toBe(true);
      expect(page.receipt).toMatchObject({ endedBy: "navvi", browser: "left running" });
    } finally {
      await client.close();
      await loose.stop();
    }
  }, 120_000);
});

// ------------------------------------------------------------- the probe

describe("the capability probe", () => {
  const grant = parseGrant(["https://example.com"]);
  let gateway: Gateway;
  beforeAll(async () => {
    gateway = await startGateway(grant);
  });
  afterAll(() => gateway.close());

  it("reports local-process as it is: no reconnect operation, and nothing kept between sessions", async () => {
    const browser = defaultBrowser(process.env);
    const request = launchRequest(gateway, grant, { browser, account: null, headed: false });
    expect(await probe(localProcess(browserPins()), request)).toEqual({ reconnect: "unsupported", persistence: "no" });
  }, 180_000);

  describe("on Chromium it did not launch", () => {
    let remote: RemoteChromium;
    let other: RemoteChromium;
    beforeAll(async () => {
      [remote, other] = await Promise.all([startRemoteChromium(), startRemoteChromium()]);
    });
    afterAll(async () => {
      await remote?.stop();
      await other?.stop();
    });
    const request = () => launchRequest(gateway, grant, { browser: "chromium", account: "fixture", headed: false });

    it("reports test-remote as it is: a tab survives a dropped connection, and nothing is kept between sessions", async () => {
      expect(await probe(testRemote(remote.endpoint), request())).toEqual({ reconnect: "yes", persistence: "no" });
      // The probe's tab did not stay, and the browser did.
      const tabs = (await (await fetch(`${remote.endpoint}/json/list`)).json()) as Array<{ type: string; url: string }>;
      expect(tabs.filter((tab) => tab.type === "page").map((tab) => tab.url)).toEqual(["about:blank"]);
      expect(remote.alive()).toBe(true);
    }, 180_000);

    it("reports no when a provider's reconnect does not find the tab that was left", async () => {
      expect((await probe(testRemote(remote.endpoint, { reconnectTo: other.endpoint }), request())).reconnect).toBe("no");
    }, 180_000);

    it("reports no when the reconnected session does not become ready, though the tab is there", async () => {
      expect((await probe(testRemote(remote.endpoint, { reconnectNeverReady: true }), request())).reconnect).toBe("no");
    }, 180_000);

    it("reconnects by the id of a session the provider launched, and by no other", async () => {
      const provider = testRemote(remote.endpoint);
      await expect(provider.reconnect!("test-remote-made-up", request())).rejects.toThrow(/has no session/);
      // Nor by the id of a session that was closed.
      const session = await provider.launch(request());
      await session.ready();
      expect((await session.close({ by: "caller", reason: "done" })).browser).toBe("left running");
      await expect(provider.reconnect!(session.id, request())).rejects.toThrow(/has no session/);
    }, 60_000);
  });

  describe("on a provider made up here", () => {
    const request = () => launchRequest(gateway, grant, { browser: "chromium", account: null, headed: false });
    const probePage = (url: string, sent: string): PageCapture => ({ url, status: 200, title: "navvi probe", text: `${PROBE_TEXT}${sent}`, links: [], requests: [url] });
    /** A provider whose sessions answer with `read`, which is told how many sessions came before. */
    const made = (read: (url: string, session: number) => PageCapture): Provider => {
      let sessions = 0;
      return {
        name: "made-up",
        account: "none",
        browsers: ["chromium"],
        launch: async () => {
          const session = (sessions += 1);
          const driver: PageDriver = { browser: "chromium", name: "playwright", read: async (url) => read(url, session), close: async () => "ended" };
          return sessionOf({ id: `m-${session}`, provider: "made-up", account: null, endpoint: null, expiry: { idleMs: null, leaseMs: null }, starting: Promise.resolve(driver) });
        },
      };
    };
    /** Sessions that share one cookie jar, or each have their own. */
    const jars = (shared: boolean) => {
      const kept = new Map<number, string>();
      return made((url, session) => {
        const jar = shared ? 0 : session;
        const sent = kept.get(jar) ?? "none";
        const marker = new URL(url).searchParams.get("set");
        if (marker !== null) kept.set(jar, marker);
        return probePage(url, sent);
      });
    };

    it("reports yes when a provider keeps what a session stored, and no when it does not", async () => {
      expect(await probe(jars(true), request())).toEqual({ reconnect: "unsupported", persistence: "yes" });
      expect(await probe(jars(false), request())).toEqual({ reconnect: "unsupported", persistence: "no" });
    });

    it("does not answer when it could not look", async () => {
      // A cookie that is not kept inside one session.
      await expect(probe(made((url) => probePage(url, "none")), request())).rejects.toThrow(/was not kept inside one session/);
      // A second session whose page did not load, or loaded as something else: that is not a no.
      let marker = "";
      const remembering = (answer: (url: string) => PageCapture): Provider =>
        made((url, session) => {
          if (session > 1) return answer(url);
          const set = new URL(url).searchParams.get("set");
          if (set !== null) marker = set;
          return probePage(url, set !== null ? "none" : marker);
        });
      await expect(probe(remembering((url) => ({ url, status: null, failure: "the page did not load", title: "", text: "", links: [], requests: [url] })), request())).rejects.toThrow(/the probe's page was not read \(the page did not load\)/);
      await expect(probe(remembering((url) => ({ url, status: 200, title: "Sign in", text: "Please sign in.", links: [], requests: [url] })), request())).rejects.toThrow(/the probe's page was not read/);
    });
  });
});
