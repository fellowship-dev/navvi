import { afterEach, describe, expect, it, vi } from "vitest";

/** What camoufox-js was asked for. The mock stands in for it, so no browser is needed or started. */
const { asked } = vi.hoisted(() => ({ asked: [] as Array<Record<string, unknown>> }));
vi.mock("camoufox-js", () => ({
  launchOptions: async (options: Record<string, unknown>) => {
    asked.push(options);
    return { firefoxUserPrefs: { "an.existing.pref": 1 } };
  },
}));

import { camoufoxLaunchOptions, PROXY_ONLY_EXCLUDED_ADDONS, PROXY_ONLY_PREFS } from "../src/browser/launch.js";

/**
 * `navvi mcp` starts Camoufox with `proxyOnly`. The ad blocker Camoufox bundles
 * holds a page's requests in a browser's first seconds, so a page was read
 * before its request to another origin had been sent. A proxy-only browser
 * starts without it; every other Camoufox this package starts is unchanged.
 */
describe("a proxy-only Camoufox", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    asked.length = 0;
  });

  it("starts without the bundled ad blocker, and with the proxy as its only route", async () => {
    // A path stands for a downloaded browser, so nothing is looked up or downloaded.
    vi.stubEnv("NAVVI_CAMOUFOX_PATH", "/nowhere/camoufox");
    const options = await camoufoxLaunchOptions({ headed: false, proxyUrl: "http://127.0.0.1:9", proxyOnly: true });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ proxy: "http://127.0.0.1:9", exclude_addons: ["UBO"] });
    expect(PROXY_ONLY_EXCLUDED_ADDONS).toEqual(["UBO"]);
    expect(options.firefoxUserPrefs).toMatchObject({ "an.existing.pref": 1, ...PROXY_ONLY_PREFS });
  });

  it("is the only one: a crawl's Camoufox keeps its addons and its preferences", async () => {
    vi.stubEnv("NAVVI_CAMOUFOX_PATH", "/nowhere/camoufox");
    const options = await camoufoxLaunchOptions({ headed: false });
    expect(asked).toHaveLength(1);
    expect(asked[0]).not.toHaveProperty("exclude_addons");
    expect(options.firefoxUserPrefs).toEqual({ "an.existing.pref": 1 });
    // A crawl through a proxy is not proxy-only either.
    asked.length = 0;
    const proxied = await camoufoxLaunchOptions({ headed: false, proxyUrl: "http://127.0.0.1:9" });
    expect(asked[0]).toMatchObject({ proxy: "http://127.0.0.1:9" });
    expect(asked[0]).not.toHaveProperty("exclude_addons");
    expect(proxied.firefoxUserPrefs).toEqual({ "an.existing.pref": 1 });
  });
});
