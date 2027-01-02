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
 *   neither its text nor its links were cut, and no request the page or its frames made while it was
 *   read was refused, failed, was answered with a 5xx or had no answer when the
 *   text was taken (`whyMissing` is the rule). A worker's requests are held to the grant by the gateway,
 *   but a browser may not report them as the page's, so a refused one may be
 *   missing from `refused`, and one that failed from `reason`. Nor is a
 *   WebSocket that failed, or an answer that had begun and was still coming.
 * - `partial`: the page loaded, but the capture is not the whole page: it has
 *   no visible text, some of what it asked for was refused or did not come, the text, the
 *   links or a link's text were cut at a limit, or the status of the document
 *   is not known. `reason` says which. A list cut in `page` is said there, in
 *   `cut`, and does not make the capture partial, which is about text and links.
 * - `denied`: the grant refused the request before the browser was asked, or a
 *   redirect left the grant. Nothing was sent to the refused origin. A `ref`
 *   that is not a link of the page last read is `denied` too.
 * - `blocked`: the browser could not read the page: it did not load, it
 *   answered with an error status, or the browser could not start.
 */
export const OUTCOMES = ["complete", "partial", "denied", "blocked"] as const;
export type Outcome = (typeof OUTCOMES)[number];

export const OPERATIONS = ["read", "follow", "close"] as const;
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

export const LIMITS = { textChars: 20_000, links: 200, linkTextChars: 200, headings: 100, headingChars: 200, tags: 100, tagChars: 2_000, pageChars: 20_000 } as const;

const ABOUT_BLANK = "about:blank";

/** Runs one call at a time, in the order they were made. A call that failed does not hold up the next. */
export class Queue {
  private last: Promise<unknown> = Promise.resolve();

  run<T>(call: () => Promise<T>): Promise<T> {
    const next = this.last.then(call);
    this.last = next.catch(() => undefined);
    return next;
  }
}

/** Why a `follow` is denied when its `ref` is missing or is not a link of the page last read. */
export function notALink(ref: string | undefined): string {
  return `${ref === undefined ? "follow needs a ref" : `"${ref}" is not a link of the page last read`}; read the page again and use a ref from that result`;
}

export const READ_NEEDS_URL = "read needs a url";

/**
 * What is refused before a browser is asked for anything: an address that is
 * not one, is not http or https, carries a user name or a password, or is
 * outside the grant. Answers with the address to read, or with the denial.
 * The address with a user name or a password is not repeated in the denial.
 */
export function admit(grant: Grant, raw: string): { source: string; denied?: undefined } | { denied: NavigateResult } {
  const denied = (source: string, reason: string): { denied: NavigateResult } => ({ denied: { outcome: "denied", source, reason, granted: [...grant.origins] } });
  let requested: URL;
  try {
    requested = new URL(raw);
  } catch {
    return denied(raw, "not a URL");
  }
  const source = requested.href;
  if (originOf(source) === null) return denied(source, "only http and https addresses can be read");
  if (requested.username || requested.password) return denied(`${requested.origin}${requested.pathname}`, "the address carries a user name or a password");
  if (!isGranted(grant, source)) return denied(source, `${requested.origin} is not a granted origin`);
  return { source };
}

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
 * One page at a time: calls are queued.
 */
export class Navigator {
  private session: ProviderSession | undefined;
  private driver: PageDriver | undefined;
  private observation = 0;
  private links = new Map<string, string>();
  private current: string = ABOUT_BLANK;
  private readonly queue = new Queue();

  constructor(private readonly options: NavigatorOptions) {}

  navigate(request: NavigateRequest): Promise<NavigateResult> {
    return this.queue.run(() => this.handle(request));
  }

  /** Ends the browser session and answers with its receipt; undefined when none was open. The next read asks for a new one. */
  async close(cause: CloseCause): Promise<CloseReceipt | undefined> {
    const session = this.session;
    this.session = undefined;
    this.driver = undefined;
    this.links.clear();
    this.current = ABOUT_BLANK;
    return session?.close(cause);
  }

  private async handle(request: NavigateRequest): Promise<NavigateResult> {
    if (request.operation === "close") {
      const source = this.current;
      const receipt = await this.close({ by: "caller", reason: "the caller asked to close" });
      return { outcome: "complete", source, ...(receipt !== undefined ? { receipt } : {}) };
    }
    if (request.operation === "follow") {
      const target = request.ref === undefined ? undefined : this.links.get(request.ref);
      if (target === undefined) {
        return { outcome: "denied", source: this.current, reason: notALink(request.ref) };
      }
      return this.read(target);
    }
    if (request.url === undefined) return { outcome: "denied", source: this.current, reason: READ_NEEDS_URL };
    return this.read(request.url);
  }

  private denied(source: string, reason: string): NavigateResult {
    return { outcome: "denied", source, reason, granted: [...this.options.grant.origins] };
  }

  private async read(raw: string): Promise<NavigateResult> {
    const { grant } = this.options;
    const admitted = admit(grant, raw);
    if (admitted.denied !== undefined) return admitted.denied;
    const source = admitted.source;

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
    const text = capture.text.trim();
    // The driver says when it cut; a length over the limit says so for a driver that did not.
    const textCut = capture.textCut === true || text.length > LIMITS.textChars;
    // A WebSocket is held to the origin it would reach over http.
    const asked = capture.requests.map((url) => url.replace(/^ws(s?):/i, "http$1:"));
    const refused = [...new Set(asked.flatMap((url) => {
      const origin = originOf(url);
      return origin === null || grant.origins.includes(origin) ? [] : [origin];
    }))];

    // A part from outside the grant did not come either; `refused` already says so.
    // Each origin is named once, like there, with what became of its parts.
    const missing = new Map<string, string[]>();
    for (const { url, why } of capture.missing ?? []) {
      const origin = originOf(url);
      if (origin === null || !grant.origins.includes(origin)) continue;
      const said = missing.get(origin) ?? [];
      // Of several server errors the first is given.
      if (!said.some((one) => one === why || (one.startsWith("answered") && why.startsWith("answered")))) missing.set(origin, [...said, why]);
    }

    const reasons: string[] = [];
    if (text === "") reasons.push("the page has no visible text");
    if (refused.length > 0) reasons.push(`the page asked for ${refused.length === 1 ? "an origin" : "origins"} outside the grant, which ${refused.length === 1 ? "was" : "were"} refused`);
    if (unreached.length > 0) reasons.push(`the page asked for ${unreached.join(", ")}, which is granted but resolves to a private address or did not resolve within ten seconds, and was refused`);
    if (missing.size > 0) reasons.push(`the page asked for parts that did not come: ${[...missing].map(([origin, said]) => `${origin} ${said.join(" and ")}`).join(", ")}`);
    if (textCut) reasons.push(`the text was cut at ${LIMITS.textChars} characters`);
    if (linksCut) reasons.push(`the links were cut at ${LIMITS.links}`);
    if (labelsCut > 0) reasons.push(`${labelsCut === 1 ? "a link's text was" : `the text of ${labelsCut} links was`} cut at ${LIMITS.linkTextChars} characters`);
    if (capture.status === null) reasons.push("the browser did not report the page's status");

    return {
      outcome: reasons.length === 0 ? "complete" : "partial",
      source,
      ...moved,
      ...(reasons.length > 0 ? { reason: reasons.join("; ") } : {}),
      ...(capture.status !== null ? { status: capture.status } : {}),
      title: capture.title,
      text: text.slice(0, LIMITS.textChars),
      links,
      ...(capture.page !== undefined ? { page: capture.page } : {}),
      ...(refused.length > 0 ? { refused, granted: [...grant.origins] } : {}),
      ...by,
    };
  }
}
