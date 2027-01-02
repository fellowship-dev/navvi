import { isUsableResponse } from "../browser/network-capture.js";
import type { BrowserName } from "../input/schema.js";
import { DriverError, type PageCapture, type PageDriver, type PageFacts } from "./driver.js";
import { isGranted, originOf, type Grant } from "./grant.js";
import type { CloseCause, CloseReceipt, ProviderSession } from "./provider.js";

/**
 * What one `navigate` call ended as. There is no fifth word and no result
 * without one.
 *
 * - `complete`: the page loaded with a status below 400, has visible text,
 *   the result reaches the end of it, its links were not cut, and no request the page or its frames made while it was
 *   read was refused. A worker's requests are held to the grant by the gateway,
 *   but a browser may not report them as the page's, so a refused one may be
 *   missing from `refused`.
 * - `partial`: the page loaded, but the capture is not the whole page: it has
 *   no visible text, some of what it asked for was refused, the text, the
 *   links or a link's text were cut at a limit, or the status of the document
 *   is not known. `reason` says which. A list cut in `page` is said there, in
 *   `cut`, and does not make the capture partial, which is about text and links.
 *   A part of the text is `partial` while more of it is left, and the last part
 *   when the page was partial for another reason.
 * - `denied`: the grant refused the request before the browser was asked, or a
 *   redirect left the grant. Nothing was sent to the refused origin. A `ref`
 *   that is not a link of the page last read is `denied` too, and so is `more`
 *   when no text is left.
 * - `blocked`: the browser could not read the page: it did not load, it
 *   answered with an error status, or the browser could not start.
 */
export const OUTCOMES = ["complete", "partial", "denied", "blocked"] as const;
export type Outcome = (typeof OUTCOMES)[number];

export const OPERATIONS = ["read", "follow", "more", "close"] as const;
export type Operation = (typeof OPERATIONS)[number];

export interface NavigateRequest {
  operation: Operation;
  url?: string | undefined;
  ref?: string | undefined;
}

export interface LinkRecord {
  /** Names this link in the observation it came from; `follow` takes it. */
  ref: string;
  text: string;
  url: string;
  /** False when the link leaves the grant: following it is denied. */
  granted: boolean;
}

export interface NavigateResult {
  outcome: Outcome;
  /** The address this result is about: the one asked for, or the link's. */
  source: string;
  /** Why the outcome is not `complete`; absent when it is. */
  reason?: string;
  /** The address of the page that was read, when a redirect inside the grant moved it. */
  url?: string;
  status?: number;
  title?: string;
  text?: string;
  /** How many characters of the text that is held come after `text`, counted as JavaScript counts them; `more` gives the next part. Absent when none is left. */
  textLeft?: number;
  /** Absent from the parts `more` gives: the links came with the page, and their refs still work. */
  links?: LinkRecord[];
  /** What the page says about itself. Absent from a capture when it could not be read. */
  page?: PageFacts;
  /** Origins outside the grant that the page asked for. A granted host the gateway refused is named in `reason`. */
  refused?: string[];
  /** The origins this server may reach. Given with an origin that was denied and with a capture that lists refused origins. */
  granted?: string[];
  browser?: BrowserName;
  driver?: PageDriver["name"];
  /** Given when a browser session was ended: by `close`, and by a read that is `blocked` because the browser failed. Who ended it, when, why, and what became of the browser. */
  receipt?: CloseReceipt;
}

export const LIMITS = { textChars: 20_000, heldChars: 400_000, links: 200, linkTextChars: 200, headings: 100, headingChars: 200, tags: 100, tagChars: 2_000, pageChars: 20_000 } as const;

const ABOUT_BLANK = "about:blank";

export interface NavigatorOptions {
  grant: Grant;
  /** Asks the provider for a browser session. Called on the first read, and again after `close`. */
  start: () => Promise<ProviderSession>;
  /** Watches the gateway for one read; see `Gateway.watch`. Settling gives the granted hosts it refused to connect to. */
  watch?: () => { settle(): Promise<string[]> };
}

/**
 * The policy between the tool and the browser. It refuses what the grant does
 * not cover before a driver is asked, names links so a caller can follow one
 * without writing a selector, and turns a capture into one of four outcomes.
 * It holds the text of the page last read, so a long one is read on as
 * it was, up to `LIMITS.heldChars`, with nothing asked of the site again.
 * One page at a time: calls are queued.
 */
export class Navigator {
  private session: ProviderSession | undefined;
  private driver: PageDriver | undefined;
  private observation = 0;
  private links = new Map<string, string>();
  private held: HeldText | undefined;
  private current: string = ABOUT_BLANK;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: NavigatorOptions) {}

  navigate(request: NavigateRequest): Promise<NavigateResult> {
    const next = this.queue.then(() => this.handle(request));
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** Ends the browser session and answers with its receipt; undefined when none was open. The next read asks for a new one. */
  async close(cause: CloseCause): Promise<CloseReceipt | undefined> {
    const session = this.session;
    this.session = undefined;
    this.driver = undefined;
    this.links.clear();
    this.held = undefined;
    this.current = ABOUT_BLANK;
    return session?.close(cause);
  }

  private async handle(request: NavigateRequest): Promise<NavigateResult> {
    if (request.operation === "close") {
      const source = this.current;
      const receipt = await this.close({ by: "caller", reason: "the caller asked to close" });
      return { outcome: "complete", source, ...(receipt !== undefined ? { receipt } : {}) };
    }
    if (request.operation === "more") return this.more(request);
    if (request.operation === "follow") {
      const target = request.ref === undefined ? undefined : this.links.get(request.ref);
      if (target === undefined) {
        return { outcome: "denied", source: this.current, reason: `${request.ref === undefined ? "follow needs a ref" : `"${request.ref}" is not a link of the page last read`}; read the page again and use a ref from that result` };
      }
      return this.read(target);
    }
    if (request.url === undefined) return { outcome: "denied", source: this.current, reason: "read needs a url" };
    return this.read(request.url);
  }

  /** The next part of the text of the page last read. The browser is not asked for anything. */
  private more(request: NavigateRequest): NavigateResult {
    const { held } = this;
    // The caller may mean another page: say so rather than answer with this one.
    if (request.url !== undefined || request.ref !== undefined) return { outcome: "denied", source: this.current, reason: "more takes no url and no ref: it gives the next part of the page last read" };
    if (held === undefined || held.at >= held.text.length) return { outcome: "denied", source: this.current, reason: "there is no more text of the page last read" };
    const { reasons, ...part } = takePart(held);
    return { outcome: reasons.length === 0 ? "complete" : "partial", ...held.page, ...(reasons.length > 0 ? { reason: reasons.join("; ") } : {}), ...part };
  }

  private denied(source: string, reason: string): NavigateResult {
    return { outcome: "denied", source, reason, granted: [...this.options.grant.origins] };
  }

  private async read(raw: string): Promise<NavigateResult> {
    const { grant } = this.options;
    let requested: URL;
    try {
      requested = new URL(raw);
    } catch {
      return this.denied(raw, "not a URL");
    }
    const source = requested.href;
    if (originOf(source) === null) return this.denied(source, "only http and https addresses can be read");
    if (requested.username || requested.password) return this.denied(`${requested.origin}${requested.pathname}`, "the address carries a user name or a password");
    if (!isGranted(grant, source)) return this.denied(source, `${requested.origin} is not a granted origin`);

    let capture: PageCapture;
    let driver: PageDriver;
    // The gateway's decisions are counted for the read in which the request arrived.
    const watch = this.options.watch?.();
    try {
      this.session ??= await this.options.start();
      // Ready means the browser answered a command, not that it was asked for.
      driver = this.driver ??= await this.session.ready();
      capture = await driver.read(source);
    } catch (error) {
      await watch?.settle().catch(() => undefined);
      const said = error instanceof Error ? (error.message.split("\n")[0] ?? error.message) : String(error);
      const reason = error instanceof DriverError ? said : `the browser failed: ${said}`;
      // A driver that threw is in an unknown state: end its session, and let the next read ask for a clean one.
      const receipt = await this.close({ by: "navvi", reason }).catch(() => undefined);
      return { outcome: "blocked", source, reason, ...(receipt !== undefined ? { receipt } : {}) };
    }
    // Waits for every request the gateway received during the read to be decided.
    const unreached = (await watch?.settle()) ?? [];
    const by = { browser: driver.browser, driver: driver.name };
    // A new page was asked for: the links of the one before are no longer on screen.
    this.links.clear();
    this.held = undefined;
    this.current = source;

    // Checked before anything from the capture is used: the gateway gave the browser nothing from this origin.
    if (!isGranted(grant, capture.url)) {
      return { ...this.denied(source, `the page redirected to ${originOf(capture.url) ?? "an address that is not http or https"}, which is not a granted origin`), ...by };
    }
    const moved = capture.url === source ? {} : { url: capture.url };
    if (capture.failure !== undefined) return { outcome: "blocked", source, ...moved, reason: `the page did not load: ${capture.failure}`, ...by };
    // The repository's one rule for "did this answer at all" (an error status is not an answer).
    if (capture.status !== null && !isUsableResponse({ url: capture.url, status: capture.status, body: undefined })) return { outcome: "blocked", source, ...moved, status: capture.status, reason: `the page answered with status ${capture.status}`, ...by };

    this.observation += 1;
    const links: LinkRecord[] = [];
    let linksCut = capture.linksCut === true;
    let labelsCut = 0;
    for (const link of capture.links) {
      if (originOf(link.url) === null) continue;
      if (links.length >= LIMITS.links) {
        linksCut = true;
        break;
      }
      const ref = `p${this.observation}-l${links.length + 1}`;
      this.links.set(ref, link.url);
      const label = link.text.replace(/\s+/g, " ").trim();
      if (link.cut === true || label.length > LIMITS.linkTextChars) labelsCut += 1;
      links.push({ ref, text: label.slice(0, LIMITS.linkTextChars), url: link.url, granted: isGranted(grant, link.url) });
    }
    // A text that was cut was trimmed before: a space at its end is where the cut fell.
    const whole = capture.textCut === true ? capture.text : capture.text.trim();
    const text = whole.slice(0, cutAt(whole, LIMITS.heldChars));
    // The driver says when it cut; a length over the limit says so for a driver that did not.
    const textCut = capture.textCut === true || whole.length > LIMITS.heldChars;
    // A WebSocket is held to the origin it would reach over http.
    const asked = capture.requests.map((url) => url.replace(/^ws(s?):/i, "http$1:"));
    const refused = [...new Set(asked.flatMap((url) => {
      const origin = originOf(url);
      return origin === null || grant.origins.includes(origin) ? [] : [origin];
    }))];

    const reasons: string[] = [];
    if (text.trim() === "") reasons.push("the page has no visible text");
    if (refused.length > 0) reasons.push(`the page asked for ${refused.length === 1 ? "an origin" : "origins"} outside the grant, which ${refused.length === 1 ? "was" : "were"} refused`);
    if (unreached.length > 0) reasons.push(`the page asked for ${unreached.join(", ")}, which is granted but resolves to a private address or did not resolve within ten seconds, and was refused`);
    if (textCut) reasons.push(`the text was cut at ${text.length} characters`);
    if (linksCut) reasons.push(links.length === 0 && capture.page === undefined ? "the links and page were left out, because with them the answer would be too long to pass on" : `the links were cut at ${LIMITS.links}`);
    if (labelsCut > 0) reasons.push(`${labelsCut === 1 ? "a link's text was" : `the text of ${labelsCut} links was`} cut at ${LIMITS.linkTextChars} characters`);
    if (capture.status === null) reasons.push("the browser did not report the page's status");

    const status = capture.status !== null ? { status: capture.status } : {};
    this.held = { text, at: 0, page: { source, ...moved, ...status, title: capture.title, ...by }, reasons };
    const { reasons: all, ...part } = takePart(this.held);
    return {
      outcome: all.length === 0 ? "complete" : "partial",
      source,
      ...moved,
      ...(all.length > 0 ? { reason: all.join("; ") } : {}),
      ...status,
      title: capture.title,
      ...part,
      links,
      ...(capture.page !== undefined ? { page: capture.page } : {}),
      ...(refused.length > 0 ? { refused, granted: [...grant.origins] } : {}),
      ...by,
    };
  }
}

/** The text of the page last read, held for `more`, and what every part of it says. */
interface HeldText {
  text: string;
  /** Where the next part starts. */
  at: number;
  page: Pick<NavigateResult, "source" | "url" | "status" | "title" | "browser" | "driver">;
  /** Why the page was not complete, its length aside. */
  reasons: string[];
}

/** Where a cut at `limit` falls, so that it is never inside a character that takes two places. `READ_PAGE` cuts by the same rule. */
function cutAt(text: string, limit: number): number {
  if (text.length <= limit) return text.length;
  return /[\uD800-\uDBFF]/.test(text.charAt(limit - 1)) ? limit - 1 : limit;
}

/** Takes the next part. */
function takePart(held: HeldText): { text: string; textLeft?: number; reasons: string[] } {
  const { text, at } = held;
  const end = cutAt(text, at + LIMITS.textChars);
  held.at = end;
  const left = text.length - end;
  const part = text.slice(at, end);
  if (left === 0) return { text: part, reasons: held.reasons };
  return { text: part, textLeft: left, reasons: [...held.reasons, `${left === 1 ? "1 character of the text is" : `${left} characters of the text are`} left; more gives the next part`] };
}
