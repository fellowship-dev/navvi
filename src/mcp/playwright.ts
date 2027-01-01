import type { Page } from "playwright";
import { launch, type LaunchedBrowser } from "../browser/launch.js";
import { missingBrowserMessage, type BrowserPins } from "../browser/relaunch.js";
import { DriverError, type DriverOptions, type PageCapture, type PageDriver } from "./driver.js";
import { CANARY_TITLE, CANARY_URL } from "./gateway.js";
import { originOf } from "./grant.js";
import { parsePageContent, READ_PAGE, withoutFragment } from "./page.js";

/**
 * Camoufox, driven by the Playwright this package already pins. agent-browser
 * 0.45.1 refuses to drive Camoufox ("The Firefox engine only supports Firefox
 * and Zen Browser, but the browser reports camoufox"), so the default browser
 * is read here, through the same launch function the crawler uses.
 */

const NAVIGATION_TIMEOUT_MS = 45_000;
export const INTERRUPTED_ATTEMPTS = 3;

export interface Opened {
  /** What the document answered with; null when the browser gave no response. */
  response: { url: string; status: number } | null;
  /** Why the page did not load; undefined when it did. */
  failure?: string;
}

/**
 * Opens a page, asking again when Firefox drops the navigation. A page that was
 * redirected out of the grant can still be finishing that navigation when the
 * next read starts, and the new one is then "interrupted by another
 * navigation". Three attempts at most; after the last the read has failed, and
 * any other failure is not asked again.
 */
export async function openWithRetry(open: () => Promise<Opened["response"]>): Promise<Opened> {
  let failure = "";
  for (let attempt = 1; attempt <= INTERRUPTED_ATTEMPTS; attempt++) {
    try {
      return { response: await open() };
    } catch (error) {
      failure = error instanceof Error ? (error.message.split("\n")[0] ?? error.message) : String(error);
      if (!/interrupted by another navigation/.test(failure)) break;
    }
  }
  return { response: null, failure };
}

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
  /** The documents the tab itself was sent to during the current attempt, redirects included. */
  const documents: string[] = [];
  page.on("request", (request) => {
    requests.push(request.url());
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
      lastDocument = request.url();
      documents.push(request.url());
    }
  });
  page.on("websocket", (socket) => requests.push(socket.url()));

  async function read(url: string): Promise<PageCapture> {
    // Cleared once for the read, not for each attempt: what an interrupted attempt asked for stays in the result.
    requests.length = 0;
    lastDocument = undefined;
    const opened = await openWithRetry(async () => {
      documents.length = 0;
      const response = await page.goto(url, { waitUntil: "load", timeout: NAVIGATION_TIMEOUT_MS });
      return response === null ? null : { url: response.url(), status: response.status() };
    });
    if (opened.failure !== undefined) {
      return { url: lastDocument ?? url, status: null, failure: opened.failure, title: "", text: "", links: [], requests: [...requests] };
    }
    // One evaluation gives the address, the title, the text and the links, so they are of one document.
    const content = parsePageContent(await page.evaluate(READ_PAGE));
    const shown = originOf(content.url) !== null ? content.url : page.url();
    // The status is the one of the document that was read: the response is for its address, and the tab was
    // sent there once. A page that loaded itself again has a second document at that address; its status is not known.
    const loads = documents.filter((document) => withoutFragment(document) === withoutFragment(shown)).length;
    const answered = opened.response !== null && withoutFragment(opened.response.url) === withoutFragment(shown) && loads === 1;
    return {
      url: originOf(shown) !== null ? shown : (lastDocument ?? url),
      status: answered ? opened.response!.status : null,
      title: content.title,
      text: content.text,
      textCut: content.textCut,
      links: content.links,
      linksCut: content.linksCut,
      requests: [...requests],
    };
  }

  return { browser: "camoufox", name: "playwright", read, close: () => launched.close() };
}
