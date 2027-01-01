import path from "node:path";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import type { PlaywrightCrawlerOptions } from "crawlee";
import { chromium, type Browser, type BrowserContext, type LaunchOptions } from "playwright";
import type { BrowserName } from "../input/schema.js";
import { installSnapshot } from "./snapshot.js";
import { missingBrowser, resolveRelaunchKnobs, type LaunchCounter, type RelaunchKnobs } from "./relaunch.js";

export interface LaunchSpec {
  browser: BrowserName;
  headed: boolean;
  /** Registrable domain the persistent profile is keyed by (R40). */
  profileDomain?: string | undefined;
  profileName?: string | undefined;
  storageDir?: string | undefined;
  freshProfile?: boolean | undefined;
  proxyUrl?: string | undefined;
  /** Explicit profile directory; wins over the domain and name. */
  userDataDir?: string | undefined;
  /**
   * Camoufox only: the proxy is the browser's single route. Requests to
   * loopback go through it too (Firefox sends those direct by default) and
   * WebRTC, which does not use an HTTP proxy, is off. The ad blocker Camoufox
   * bundles is left out: while it loads its lists, in the first seconds of a
   * browser, it holds a page's requests, so a request is neither sent nor
   * reported until well after the page has loaded, and whoever reads the page
   * cannot tell what it asked for. What is reached is the proxy's decision,
   * with or without it.
   */
  proxyOnly?: boolean | undefined;
}

export interface LaunchedBrowser {
  browser: BrowserName;
  context: BrowserContext;
  /** Present when a non-persistent browser was launched. */
  raw?: Browser;
  userAgentFamily: "firefox" | "chromium";
  close(): Promise<void>;
}

export function profileDir(spec: LaunchSpec): string | undefined {
  if (spec.userDataDir) return spec.userDataDir;
  if (!spec.profileDomain) return undefined;
  const root = spec.storageDir ?? path.resolve("storage");
  const safe = (s: string) => s.replace(/[^a-zA-Z0-9.-]/g, "_");
  return path.join(root, "profiles", safe(spec.profileDomain), safe(spec.profileName ?? "default"));
}

/**
 * camoufox-js launch options. On the Apify Camoufox image the browser the
 * image fetched is at `APIFY_DEFAULT_BROWSER_PATH` (a stable symlink), so the
 * run uses it instead of the cache layout camoufox-js's own version expects;
 * `NAVVI_CAMOUFOX_PATH` does the same anywhere else.
 */
export async function camoufoxLaunchOptions(spec: { headed?: boolean | undefined; proxyUrl?: string | undefined; proxyOnly?: boolean | undefined }): Promise<LaunchOptions> {
  const { launchOptions } = await import("camoufox-js");
  const executable = process.env.NAVVI_CAMOUFOX_PATH || process.env.APIFY_DEFAULT_BROWSER_PATH;
  if (!executable) await requireCamoufoxDownloaded();
  const options = (await launchOptions({
    headless: !spec.headed,
    proxy: spec.proxyUrl,
    geoip: false,
    ...(spec.proxyOnly ? { exclude_addons: [...PROXY_ONLY_EXCLUDED_ADDONS] } : {}),
    ...(executable ? { executable_path: executable } : {}),
  })) as LaunchOptions;
  if (spec.proxyOnly) options.firefoxUserPrefs = { ...options.firefoxUserPrefs, ...PROXY_ONLY_PREFS };
  return options;
}

/** The addon Camoufox bundles that a proxy-only browser starts without; see `proxyOnly`. */
export const PROXY_ONLY_EXCLUDED_ADDONS = ["UBO"] as const;

/**
 * Firefox preferences that leave the proxy as the only route. Without the
 * first one a page reaches `127.0.0.1` and `localhost` directly, past the proxy.
 */
export const PROXY_ONLY_PREFS = {
  "network.proxy.allow_hijacking_localhost": true,
  "network.proxy.no_proxies_on": "",
  "network.proxy.failover_direct": false,
  "media.peerconnection.enabled": false,
  "network.dns.disablePrefetch": true,
  "network.prefetch-next": false,
} as const;

/**
 * Ends a run whose Camoufox was never downloaded before camoufox-js builds its
 * launch options. Left to itself camoufox-js starts a download there without
 * waiting for it. The run still ends on the missing browser, but when the
 * release lookup is refused (no network, or GitHub's limit for callers without
 * a token) the lookup's own error can end the process first, with a stack
 * trace in place of the download command. `camoufoxPath(false)` is
 * camoufox-js's check of its install directory and makes no request. Every
 * other answer, an outdated download included, is left to the launch.
 */
async function requireCamoufoxDownloaded(): Promise<void> {
  const { camoufoxPath } = await import("camoufox-js/dist/pkgman.js");
  try {
    camoufoxPath(false);
  } catch (error) {
    if (missingBrowser(error) === "camoufox") throw error;
  }
}

/**
 * KTD4 / R43: one launch function for both browsers. Camoufox runs with
 * fingerprints off (it has its own); Chromium relies on Crawlee's
 * fingerprint injection when driven by the crawler.
 */
export async function launch(spec: LaunchSpec): Promise<LaunchedBrowser> {
  const dir = await prepareProfileDir(spec);
  const proxy = spec.proxyUrl ? { server: spec.proxyUrl } : undefined;

  if (spec.browser === "camoufox") {
    const { firefox } = await import("playwright");
    const options = await camoufoxLaunchOptions(spec);
    if (dir) {
      const context = await firefox.launchPersistentContext(dir, options);
      await installSnapshot(context);
      return { browser: "camoufox", context, userAgentFamily: "firefox", close: () => context.close() };
    }
    const raw = await firefox.launch(options);
    const context = await raw.newContext();
    await installSnapshot(context);
    return { browser: "camoufox", context, raw, userAgentFamily: "firefox", close: () => raw.close() };
  }

  const options: LaunchOptions = { headless: !spec.headed, proxy };
  if (dir) {
    const context = await chromium.launchPersistentContext(dir, options);
    await installSnapshot(context);
    return { browser: "chromium", context, userAgentFamily: "chromium", close: () => context.close() };
  }
  const raw = await chromium.launch(options);
  const context = await raw.newContext();
  await installSnapshot(context);
  return { browser: "chromium", context, raw, userAgentFamily: "chromium", close: () => raw.close() };
}

/** Where Playwright keeps the Chromium this package pins; the file may not exist yet. */
export function chromiumExecutablePath(): string {
  return chromium.executablePath();
}

/** The profile directory after `freshProfile` handling; undefined when the run has no profile. */
export async function prepareProfileDir(spec: LaunchSpec): Promise<string | undefined> {
  const dir = profileDir(spec);
  if (dir && spec.freshProfile) await rm(dir, { recursive: true, force: true });
  return dir;
}

/**
 * R40: browsers drop session cookies (no expiry) on restart, so the profile
 * keeps its own jar next to the user data directory and the crawler restores
 * it into every context it opens and saves it after every page.
 */
export const PROFILE_COOKIES_FILE = "cookies.json";

type Cookie = Awaited<ReturnType<BrowserContext["cookies"]>>[number];

export async function restoreProfileCookies(dir: string, context: BrowserContext): Promise<number> {
  let raw: string;
  try {
    raw = await readFile(path.join(dir, PROFILE_COOKIES_FILE), "utf8");
  } catch {
    return 0;
  }
  let cookies: Cookie[];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return 0;
    cookies = parsed as Cookie[];
  } catch {
    return 0;
  }
  if (cookies.length === 0) return 0;
  await context.addCookies(cookies);
  return cookies.length;
}

export async function saveProfileCookies(dir: string, context: BrowserContext): Promise<void> {
  const cookies = await context.cookies().catch(() => null);
  if (!cookies) return;
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, PROFILE_COOKIES_FILE), JSON.stringify(cookies), { mode: 0o600 });
}

export type CrawleeLaunchContext = NonNullable<PlaywrightCrawlerOptions["launchContext"]>;
export type CrawleeBrowserPoolOptions = NonNullable<PlaywrightCrawlerOptions["browserPoolOptions"]>;

export interface CrawleeLaunchPieces {
  launchContext: CrawleeLaunchContext;
  browserPoolOptions: CrawleeBrowserPoolOptions;
  userAgentFamily: "firefox" | "chromium";
  /** The persistent profile directory, when the run has one. */
  userDataDir: string | undefined;
}

/** U16: the retirement knobs and launch counter a run wants the pool to use. */
export interface LaunchDiagnostics {
  knobs?: RelaunchKnobs;
  counter?: LaunchCounter;
}

/**
 * KTD4: the Crawlee `launchContext` and `browserPoolOptions` for the one
 * PlaywrightCrawler. Camoufox: the firefox launcher with camoufox-js launch
 * options and Crawlee fingerprints off (Camoufox ships its own). Chromium:
 * Crawlee fingerprints on. A persistent profile becomes `userDataDir`; with
 * one it, only one browser may own the directory, so the pool never opens a
 * second one.
 */
export async function buildCrawleeLaunchContext(spec: LaunchSpec, diagnostics: LaunchDiagnostics = {}): Promise<CrawleeLaunchPieces> {
  const userDataDir = await prepareProfileDir(spec);
  const knobs = diagnostics.knobs ?? resolveRelaunchKnobs();
  // One browser for the whole run, profile or not.
  //
  // Crawlee's defaults retire a browser after 100 pages and launch a
  // replacement. Two Apify runs died on that relaunch on 2026-09-21 -- the
  // crawler finished cleanly ("50 requests: 50 succeeded") and the run then
  // failed with `Failed to launch browser ... /pw-browsers/chrome`. `record`
  // mode opens an extra sample page per request, so ~50 requests is already
  // ~100 pages. These options used to apply only when a persistent profile
  // forced them (one browser may own a user data directory), which left every
  // `store` run -- that is, every unattended run -- on the defaults. A run has
  // no reason to churn browsers either way, and churning is what breaks.
  //
  // U16: `retireBrowserAfterPageCount` is a knob rather than a constant now,
  // because forcing a relaunch cheaply is how the relaunch gets explained. It
  // defaults to the value above, so nothing changes unless a run asks.
  const pool: CrawleeBrowserPoolOptions = {
    maxOpenPagesPerBrowser: 1_000,
    retireBrowserAfterPageCount: knobs.retireBrowserAfterPageCount,
    closeInactiveBrowserAfterSecs: 3_600,
  };
  if (diagnostics.counter) {
    pool.preLaunchHooks = [(pageId, launchContext) => diagnostics.counter!.onPreLaunch(pageId, launchContext)];
    pool.postLaunchHooks = [(pageId, controller) => diagnostics.counter!.onPostLaunch(pageId, controller)];
  }
  if (spec.browser === "camoufox") {
    const { firefox } = await import("playwright");
    const options = await camoufoxLaunchOptions(spec);
    const launchContext: CrawleeLaunchContext = { launcher: firefox, launchOptions: options, useIncognitoPages: false };
    if (userDataDir) launchContext.userDataDir = userDataDir;
    return { launchContext, browserPoolOptions: { ...pool, useFingerprints: false }, userAgentFamily: "firefox", userDataDir };
  }
  const launchContext: CrawleeLaunchContext = { launcher: chromium, launchOptions: { headless: !spec.headed }, useIncognitoPages: false };
  if (spec.proxyUrl) launchContext.proxyUrl = spec.proxyUrl;
  if (userDataDir) launchContext.userDataDir = userDataDir;
  return { launchContext, browserPoolOptions: { ...pool, useFingerprints: true }, userAgentFamily: "chromium", userDataDir };
}
