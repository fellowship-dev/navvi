import type { Page } from "playwright";
import { launch, type LaunchedBrowser } from "../browser/launch.js";
import { missingBrowserMessage, type BrowserPins } from "../browser/relaunch.js";
import { DriverError, type DriverOptions, type PageCapture, type PageDriver } from "./driver.js";
import { CANARY_TITLE, CANARY_URL } from "./gateway.js";

/**
 * Camoufox, driven by the Playwright this package already pins. agent-browser
 * 0.45.1 refuses to drive Camoufox ("The Firefox engine only supports Firefox
 * and Zen Browser, but the browser reports camoufox"), so the default browser
 * is read here, through the same launch function the crawler uses.
 */

const NAVIGATION_TIMEOUT_MS = 45_000;
const MAX_LINKS = 500;

export async function startPlaywright(options: DriverOptions, pins: BrowserPins): Promise<PageDriver> {
  let launched: LaunchedBrowser;
  try {
    launched = await launch({ browser: "camoufox", headed: options.headed, proxyUrl: options.gatewayUrl, proxyOnly: true });
  } catch (error) {
    throw new DriverError(missingBrowserMessage(error, pins) ?? `Camoufox did not start: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
  }
  let page: Page;
  try {
    page = await launched.context.newPage();
    // The browser must show the page only the gateway serves before it is given anything else.
    await page.goto(CANARY_URL, { timeout: NAVIGATION_TIMEOUT_MS });
    if ((await page.title()) !== CANARY_TITLE) throw new Error("the gateway's page did not load");
  } catch (error) {
    await launched.close().catch(() => undefined);
    throw new DriverError(`Camoufox did not start behind the gateway, so nothing was opened: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
  }

  const requests: string[] = [];
  let lastDocument: string | undefined;
  page.on("request", (request) => {
    requests.push(request.url());
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) lastDocument = request.url();
  });

  page.on("websocket", (socket) => requests.push(socket.url()));

  async function read(url: string): Promise<PageCapture> {
    requests.length = 0;
    lastDocument = undefined;
    let status: number | null = null;
    let failure: string | undefined;
    try {
      const response = await page.goto(url, { waitUntil: "load", timeout: NAVIGATION_TIMEOUT_MS });
      status = response?.status() ?? null;
    } catch (error) {
      failure = error instanceof Error ? (error.message.split("\n")[0] ?? error.message) : String(error);
    }
    const shown = page.url();
    const capture: PageCapture = { url: failure === undefined && /^https?:/.test(shown) ? shown : (lastDocument ?? url), status, failure, title: "", text: "", links: [], requests: [...requests] };
    if (failure !== undefined) return capture;
    capture.title = await page.title();
    capture.text = await page.evaluate(() => document.body?.innerText ?? "");
    capture.links = await page.evaluate((max) => {
      const seen: Array<{ text: string; url: string }> = [];
      for (const anchor of Array.from(document.querySelectorAll("a[href]"))) {
        if (seen.length >= max) break;
        const link = anchor as HTMLAnchorElement;
        if (link.getClientRects().length === 0) continue;
        seen.push({ text: (link.innerText || link.getAttribute("aria-label") || "").trim(), url: link.href });
      }
      return seen;
    }, MAX_LINKS);
    capture.requests = [...requests];
    return capture;
  }

  return { browser: "camoufox", name: "playwright", read, close: () => launched.close() };
}
