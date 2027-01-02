import type { Page, Request, Response } from "playwright";
import { launch, type LaunchedBrowser } from "../browser/launch.js";
import { missingBrowserMessage, type BrowserPins } from "../browser/relaunch.js";
import type { BrowserName } from "../input/schema.js";
import { DriverError, type BrowserFate, type DriverOptions, type PageCapture, type PageDriver } from "./driver.js";
import { CANARY_TITLE, CANARY_URL } from "./gateway.js";
import { originOf } from "./grant.js";
import { parsePageContent, READ_PAGE, withoutFragment, withRobotsHeader, type PageContent } from "./page.js";

/**
 * Camoufox, driven by the Playwright this package already pins. agent-browser
 * 0.45.1 refuses to drive Camoufox ("The Firefox engine only supports Firefox
 * and Zen Browser, but the browser reports camoufox"), so the default browser
 * is read here, through the same launch function the crawler uses.
 */

const NAVIGATION_TIMEOUT_MS = 45_000;
export const INTERRUPTED_ATTEMPTS = 3;
/** How long the page a page sent the tab to may take to load, counted once from when the read first waits for it. After that the read has failed. */
const SENT_ON_TIMEOUT_MS = 10_000;
/** How often the tab is asked whether it has arrived. */
const ARRIVAL_POLL_MS = 50;
/** How long the browser may take to answer with the page's text. A tab that is between two documents does not answer. */
const CAPTURE_TIMEOUT_MS = 5_000;
/** How often the page's text is asked for when the tab changed document under the question. */
const CAPTURE_ATTEMPTS = 2;

export interface Opened {
  /** What the document answered with, and its robots header if it had one; null when the browser gave no response. */
  response: { url: string; status: number; robots?: string | undefined } | null;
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

/** Opens a page only the gateway serves; throws when the browser does not show it. */
export async function showsCanary(page: Page, url: string): Promise<void> {
  await page.goto(url, { timeout: NAVIGATION_TIMEOUT_MS });
  if ((await page.title()) !== CANARY_TITLE) throw new Error("the gateway's page did not load");
}

export async function startPlaywright(options: DriverOptions, pins: BrowserPins): Promise<PageDriver> {
  let launched: LaunchedBrowser;
  try {
    launched = await launch({ browser: "camoufox", headed: options.headed, proxyUrl: options.gatewayUrl, proxyOnly: true });
  } catch (error) {
    // A browser that is not downloaded never started. Any other failure can come after Firefox was running, so nothing is claimed.
    const missing = missingBrowserMessage(error, pins);
    if (missing !== undefined && missing !== null) throw new DriverError(missing, "never started");
    throw new DriverError(`Camoufox did not start: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`, "unknown");
  }
  let page: Page;
  try {
    page = await launched.context.newPage();
    // The browser must show the page only the gateway serves before it is given anything else.
    await showsCanary(page, CANARY_URL);
  } catch (error) {
    const fate = await launched.close().then(
      (): BrowserFate => "ended",
      (): BrowserFate => "unknown",
    );
    throw new DriverError(`Camoufox did not start behind the gateway, so nothing was opened: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`, fate);
  }
  return drivePage(page, options, {
    browser: "camoufox",
    close: async () => {
      await launched.close();
      return "ended";
    },
  });
}

const answerOf = (response: Response | null): Opened["response"] => (response === null ? null : { url: response.url(), status: response.status(), robots: response.headers()["x-robots-tag"] });

/**
 * What only Playwright's inside tells. The browser gives each navigation an id: the document it ends in and the requests
 * made for it, redirects included, have it, and nothing else does. And each document has a script context of its own,
 * which Firefox makes before it reports the document as shown. Playwright keeps all of it and its public interface gives
 * none, so it is read from inside: Playwright runs in this process, and its version is pinned to 1.60.0.
 */
interface FrameInside {
  on(name: "internalnavigation", listener: (event: { newDocument?: { documentId?: unknown }; error?: unknown }) => void): void;
  _existingMainContext(): object | null;
}
const inside = (object: Page | Request): unknown => (object as unknown as { _connection?: { toImpl?: (object: unknown) => unknown } })._connection?.toImpl?.(object);

/** The id of the navigation a request was made for; undefined when Playwright does not keep it where 1.60.0 does. */
function requestedDocument(request: Request): unknown {
  return (inside(request) as { _documentId?: unknown } | undefined)?._documentId;
}

/**
 * A question to ask at any moment: the id of the document the tab shows, when a script sent now runs in that very
 * document. Undefined when the browser has begun the next document and not reported it yet, when the context is made
 * after the report (Chromium), and when Playwright does not keep these where 1.60.0 does. Then nothing is concluded.
 */
function shownDocumentOf(page: Page): () => string | undefined {
  let reported: { id: string; context: object } | undefined;
  let context: () => object | null = () => null;
  try {
    const frame = (inside(page) as { mainFrame(): FrameInside }).mainFrame();
    context = () => frame._existingMainContext?.() ?? null;
    frame.on("internalnavigation", (event) => {
      // Without a document only the address changed; with an error the document before is still shown.
      if (event.newDocument === undefined || event.error !== undefined) return;
      const id = event.newDocument.documentId;
      const own = context();
      reported = typeof id === "string" && id !== "" && own !== null ? { id, context: own } : undefined;
    });
  } catch {
    // Not where it was: no document is ever named.
  }
  return () => (reported !== undefined && context() === reported.context ? reported.id : undefined);
}

/** Resolves with null when the work fails or takes longer than the limit. */
async function within<T>(work: Promise<T>, limitMs: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work.catch(() => null), new Promise<null>((done) => (timer = setTimeout(() => done(null), limitMs)))]);
  } finally {
    clearTimeout(timer);
  }
}

/** How long a Chromium tab may take to show what the read before left it going to. */
const TAB_SETTLE_TIMEOUT_MS = 5_000;

export interface DrivenTab {
  browser: BrowserName;
  /** Whatever ends this driver's use of the browser. */
  close: () => Promise<BrowserFate>;
  /**
   * The start of the console lines a script of the driver's own writes for each WebSocket a page opens, when the
   * context has such a script. Chromium does not report a WebSocket whose connection the gateway refused.
   */
  socketNote?: string;
}

/**
 * Reads pages in one tab that already shows the gateway's page. The browser
 * behind it is Camoufox that `startPlaywright` launched, or a Chromium that
 * `attach.ts` connected to; `close` is whatever ends this driver's use of it.
 */
export function drivePage(page: Page, options: DriverOptions, tab: DrivenTab): PageDriver {
  const { browser, close, socketNote } = tab;
  const requests: string[] = [];
  /** The last address the tab was sent to that it has not shown yet. */
  let awaited: Request | undefined;
  let lastDocument: string | undefined;
  /** The documents the tab itself was sent to during the current attempt, redirects included. */
  const documents: string[] = [];
  const shownDocument = shownDocumentOf(page);
  /** The requests for them, in the same order. */
  const documentRequests: Request[] = [];
  /** The request with which the page sent the tab on, after the one that opened it: a refresh, a script, a form. */
  let sentOn: Request | undefined;
  /** The last request of that navigation: `sentOn` itself, or the last redirect after it. Its answer is the document's. */
  let sentOnLast: Request | undefined;
  let onSentOn: () => void = () => undefined;
  /** How many loads the tab has reported. */
  let loads = 0;
  /** For each navigation whose document the tab has shown, named by its first request: how many loads had been reported when it was shown. */
  const shownAt = new WeakMap<Request, number>();
  /** The question that is open now: which request the next document the tab shows is the answer to. */
  let expecting: Promise<Response | null>;
  /**
   * Which request a document is the answer to is asked of Playwright, which keeps the two together. The order of
   * the reports does not say: the browser reports requests and documents on two paths, and a request that takes the
   * tab away can be reported before the document and the load of the page that made it. A load counted from the
   * moment of that request was then the sender's own, and the page the tab was sent to was read before it had loaded.
   *
   * One question waits for the next document at a time. It is asked before that document is shown, here and again
   * as each document is shown, so none is missed. Playwright answers it once the document is shown and it has looked
   * up that document's response, so none is left waiting for a load that does not come; for that moment the answer
   * of one document can still be on its way while the question about the next is open. No time limit: nothing waits
   * for an answer but a read, which has its own.
   */
  function expectDocument(): void {
    const asked = page.waitForNavigation({ waitUntil: "commit", timeout: 0 });
    expecting = asked;
    asked.catch(() => {
      // A navigation that failed showed no document, so nothing asked again for it. A tab that is gone is not asked.
      if (expecting === asked && !page.isClosed()) expectDocument();
    });
  }
  expectDocument();
  /** The tab has shown the page it was last sent to by a page, and has reported a load since. Documents and loads are reported on one path, in the order they happened. */
  const arrived = (): boolean => {
    const then = sentOn === undefined ? undefined : shownAt.get(sentOn);
    return then !== undefined && loads > then;
  };
  page.on("framenavigated", (frame) => {
    if (frame !== page.mainFrame()) return;
    awaited = undefined;
    // The question that was open is about this document. The next is asked before anything else is reported.
    const answer = expecting;
    const then = loads;
    expectDocument();
    answer.then(
      (response) => {
        // No response: the address changed inside one document, or the document is the answer to no request the tab still had.
        if (response === null) return;
        let first = response.request();
        for (let before = first.redirectedFrom(); before !== null; before = first.redirectedFrom()) first = before;
        shownAt.set(first, then);
      },
      () => undefined,
    );
  });
  page.on("load", () => {
    loads += 1;
  });
  if (socketNote !== undefined) {
    page.on("console", (message) => {
      const line = message.text();
      if (line.startsWith(socketNote)) requests.push(line.slice(socketNote.length));
    });
  }
  page.on("request", (request) => {
    requests.push(request.url());
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
      awaited = request;
      // A redirect continues the navigation before it; anything else after the first document is a new one.
      if (documents.length > 0 && request.redirectedFrom() === null) {
        sentOn = request;
        sentOnLast = request;
        onSentOn();
      } else if (sentOn !== undefined) {
        // A redirect of the navigation the page started: the document is the answer to its last request.
        sentOnLast = request;
      }
      lastDocument = request.url();
      documents.push(request.url());
      documentRequests.push(request);
    }
  });
  page.on("websocket", (socket) => requests.push(socket.url()));

  /**
   * Chromium says a load failed before its tab has shown the error page, and shows a page the gateway refused a
   * moment after the read that met it has answered. Whatever is asked of the tab in that moment is "interrupted by
   * another navigation", and so is what is asked after that. So a read starts when the tab has arrived where the
   * read before sent it. Camoufox has no such moment.
   */
  async function tabSettled(): Promise<void> {
    if (browser !== "chromium") return;
    const limit = Date.now() + TAB_SETTLE_TIMEOUT_MS;
    while (awaited !== undefined && Date.now() < limit) await new Promise((done) => setTimeout(done, ARRIVAL_POLL_MS));
    awaited = undefined;
  }

  /**
   * The answer to the document with this id, for when Playwright gave none. The browser can show a document before it
   * reports the request for it; Playwright then no longer joins the two, and the request is reported a moment later.
   * Only a request with the document's own id counts. A redirect on the way has that id too: it is never the answer,
   * and neither is a request that broke off. Null when no answer comes in time, or the tab shows something else by then.
   */
  async function lateAnswer(id: string): Promise<Opened["response"]> {
    const limit = Date.now() + CAPTURE_TIMEOUT_MS;
    while (Date.now() < limit) {
      const request = documentRequests.filter((one) => requestedDocument(one) === id).at(-1);
      if (request !== undefined) {
        if (request.failure() !== null) return null;
        const response = await within(request.response(), limit - Date.now());
        const redirects = response !== null && response.status() >= 300 && response.status() <= 399;
        if (response !== null && !redirects && (await within(response.finished().then(() => true), ARRIVAL_POLL_MS)) === true) return shownDocument() === id ? answerOf(response) : null;
      }
      await new Promise((done) => setTimeout(done, ARRIVAL_POLL_MS));
    }
    return null;
  }

  /** The tab or its browser is no longer there: a crash, a kill, or a provider that ended the session. */
  const lost = (): boolean => page.isClosed() || page.context().browser()?.isConnected() === false;

  /**
   * A page that did not load is a result. A browser that is gone is not: the session is over, and the caller ends
   * it. Asked after every read that failed, whichever step of it failed.
   */
  async function read(url: string): Promise<PageCapture> {
    const capture = await readPage(url);
    if (capture.failure !== undefined && lost()) throw new DriverError(`the browser was lost during the read: ${capture.failure}`, "unknown");
    return capture;
  }

  async function readPage(url: string): Promise<PageCapture> {
    await tabSettled();
    // Cleared once for the read, not for each attempt: what an interrupted attempt asked for stays in the result.
    requests.length = 0;
    lastDocument = undefined;
    /** The document the tab showed before it was asked to open the page. */
    let before: string | undefined;
    const opened = await openWithRetry(async () => {
      before = shownDocument();
      documents.length = 0;
      documentRequests.length = 0;
      sentOn = undefined;
      sentOnLast = undefined;
      const left = new Promise<null>((done) => (onSentOn = () => done(null)));
      // A page that sends the tab on while it loads never finishes loading: the read goes on with where it was sent.
      const loading = page.goto(url, { waitUntil: "load", timeout: NAVIGATION_TIMEOUT_MS });
      loading.catch(() => undefined);
      const response = await Promise.race([loading, left]);
      return answerOf(response);
    });
    const failed = (failure: string): PageCapture => ({ url: lastDocument ?? url, status: null, failure, title: "", text: "", links: [], requests: [...requests] });
    if (opened.failure !== undefined) return failed(opened.failure);
    let content: PageContent | undefined;
    let failure = "";
    /** What the address the page sent the tab to answered with; null when the page sent it nowhere, or no answer came. */
    let sentOnAnswer: Opened["response"] = null;
    /** The document the text was taken from, when Playwright gave no response for the page that was asked for. */
    let unanswered: string | undefined;
    /** When the page the tab was sent to must have loaded; set when the read first waits for it. */
    let deadline: number | undefined;
    for (let attempt = 1; attempt <= CAPTURE_ATTEMPTS && content === undefined; attempt++) {
      // What the page starts as it loads (a script's request, a refresh to another address) has been asked for before the text is taken.
      await options.quiet();
      /** The navigation the page started that the answer and the text are of; a newer one means both are taken again. */
      let settled: Request | undefined;
      while (sentOn !== settled) {
        settled = sentOn;
        // A page that is still sending the tab on when the limit has passed is not read.
        if (deadline !== undefined && Date.now() >= deadline) return failed("the page kept sending the tab to another address");
        // The text is taken from the page the tab was sent to once that page has loaded, as it is from a page that was asked for.
        deadline ??= Date.now() + SENT_ON_TIMEOUT_MS;
        for (;;) {
          // The gateway has refused an address outside the grant, and the tab does not go there: nothing is waited for.
          // Looked for on every turn, because a redirect can name such an address after the wait began.
          const outside = documents.find((document) => !options.granted(document));
          if (outside !== undefined) return { ...failed("the page sent the tab to an address outside the grant"), url: outside };
          if (arrived() && sentOn === settled) break;
          if (Date.now() >= deadline) {
            // The browser's own word for it, when it gave one: a certificate it does not trust, a connection refused.
            const why = sentOnLast?.failure()?.errorText;
            return failed(`the page sent the tab to another address, and that address had not loaded${why === undefined ? "" : `: ${why}`}`);
          }
          settled = sentOn;
          await new Promise((done) => setTimeout(done, ARRIVAL_POLL_MS));
        }
        // After redirects the document is the answer to the last request of the navigation, not to the first.
        const last = sentOnLast;
        sentOnAnswer = answerOf(last === undefined ? null : await within(last.response(), CAPTURE_TIMEOUT_MS));
        // The page that loaded may send the tab on again while the browser goes quiet: then this is done once more, within the same limit.
        await options.quiet();
      }
      const taking = sentOn;
      let timer: NodeJS.Timeout | undefined;
      try {
        // One evaluation gives the address, the title, the text and the links, so they are of one document.
        const shownBefore = shownDocument();
        const answer = page.evaluate(READ_PAGE);
        answer.catch(() => undefined);
        const late = new Promise<never>((_, expired) => {
          timer = setTimeout(() => expired(new Error("the tab was between two documents and showed neither")), CAPTURE_TIMEOUT_MS);
        });
        const taken = parsePageContent(await Promise.race([answer, late]));
        // The page sent the tab on while the text was taken: the text is the old page's, so it is taken again.
        if (sentOn !== taking || (sentOn !== undefined && !arrived())) throw new Error("the page sent the tab to another address, and the tab has not arrived there");
        content = taken;
        // The same document before and after the question, so the text is its text. Had the tab shown it already before
        // the read, only the address changed inside it, and no request is to come.
        if (opened.response === null && taking === undefined && shownBefore !== before && shownDocument() === shownBefore) unanswered = shownBefore;
      } catch (error) {
        // The tab changed document under the question. It is asked once more, when the browser is quiet again.
        failure = error instanceof Error ? (error.message.split("\n")[0] ?? error.message) : String(error);
      } finally {
        clearTimeout(timer);
      }
    }
    // Nothing was read: the result is about the last address the tab was sent to.
    if (content === undefined) return failed(failure);
    const shown = originOf(content.url) !== null ? content.url : page.url();
    const late = unanswered === undefined ? null : await lateAnswer(unanswered);
    // The status is the one of the document that was read: the response is for its address, and the tab was
    // sent there once. A page that loaded itself again has a second document at that address; its status is not known.
    const loads = documents.filter((document) => withoutFragment(document) === withoutFragment(shown)).length;
    // After the page sent the tab on, the response that counts is the one to that request.
    const response = sentOnAnswer ?? opened.response ?? late;
    const answered = response !== null && withoutFragment(response.url) === withoutFragment(shown) && loads === 1;
    return {
      url: originOf(shown) !== null ? shown : (lastDocument ?? url),
      status: answered ? response.status : null,
      title: content.title,
      text: content.text,
      textCut: content.textCut,
      links: content.links,
      linksCut: content.linksCut,
      // The header is that response's too, so it is known when the status is.
      ...withRobotsHeader(content.page, answered ? response.robots : null),
      requests: [...requests],
    };
  }

  return { browser, name: "playwright", read, close };
}
