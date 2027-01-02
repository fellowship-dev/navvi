import type { BrowserName } from "../input/schema.js";

/**
 * What a page says about itself, each value as the page gives it. A field the
 * page does not state is absent. A tag the page has twice is there twice, and
 * nothing decides which one counts.
 */
export interface PageFacts {
  /** The `lang` of the document. */
  language?: string;
  /** The address of each `link rel="canonical"`, resolved against the page. */
  canonical?: string[];
  /** The content of each `meta name="robots"`. */
  robotsTag?: string[];
  /** The `X-Robots-Tag` header of the page's response; "unknown" when the browser did not report that response. */
  robotsHeader?: string;
  /** Each `link rel="alternate"` that names a language. */
  alternates?: Array<{ language: string; url: string }>;
  /** The rendered h1, h2 and h3 that have text, in document order. */
  headings?: Array<{ level: 1 | 2 | 3; text: string }>;
  /** How many words, separated by white space, the whole visible text has, before any cut. */
  words?: number;
  /** What was left out of these fields at a limit. */
  cut?: string[];
}

/** A request of the page that brought nothing: its address, and what became of it in navvi's own words. */
export interface MissingPart {
  url: string;
  why: string;
}

/** What a browser calls a request that was given up: by the page, by a page that left, or because nobody wants the rest of it, as with a video. */
const GIVEN_UP = /^(?:net::ERR_ABORTED|NS_BINDING_ABORTED)/;
/** What Camoufox calls a request whose answer could not be used: an empty picture, a page in place of one. Without an answer it is a failure. */
const NOT_USED = /^NS_ERROR_DOM_NETWORK_ERR/;
/** What a browser may stop taking although it was answered: a video, a stream, and a beacon, whose answer no page can read. */
const LEFT_EARLY = new Set(["media", "eventsource", "ping", "beacon"]);
/** An answer without a body. Chromium calls a `fetch` that got one given up, and nothing of it is missing. */
const NO_BODY = new Set([204, 205]);
/** What may come and still not be something the browser can show. */
const MAY_BE_UNUSABLE = new Set(["media", "image"]);

/**
 * The one rule for a part that did not come. It is asked of every request sent after the page's document was asked
 * for and before the instant at which the text is taken, with what the browser had reported of it at that instant:
 * the status, once the headers of its answer came, and the error, once it ended with one. What is sent or comes
 * after that instant changes nothing. Undefined when the request was answered.
 *
 * The gateway answers 502 for a site it cannot reach, and a browser cannot tell that from a 502 of the site, so every
 * 5xx is a part that did not come. A status below 500 is the site's answer, also when it is "not found".
 */
export function whyMissing(request: { type: string; status?: number | undefined; error?: string | undefined }): string | undefined {
  const { status, error } = request;
  const type = request.type.toLowerCase();
  if (status !== undefined && status >= 500) return `answered with status ${status}`;
  if (status === undefined) return error === undefined || GIVEN_UP.test(error) ? "had not answered" : "failed";
  if (error === undefined || (GIVEN_UP.test(error) && (LEFT_EARLY.has(type) || NO_BODY.has(status)))) return undefined;
  return NOT_USED.test(error) && (status >= 400 || MAY_BE_UNUSABLE.has(type)) ? undefined : "failed";
}

/** What a driver saw of one page. Everything in it comes from the page and is untrusted. */
export interface PageCapture {
  /** The address of the document the browser ended on, after any redirect. */
  url: string;
  /** The HTTP status of that document; null when the browser could not say, or reported it for another document. */
  status: number | null;
  /** Why the browser could not load the page, in its own words; undefined when it loaded. */
  failure?: string | undefined;
  title: string;
  /** The text a person would see. */
  text: string;
  /** Links in the order the page gives them, each with its address resolved against the page. `cut` when the driver shortened the text. */
  links: Array<{ text: string; url: string; cut?: boolean }>;
  /** True when the driver left text out at its limit. */
  textCut?: boolean;
  /** True when the driver left links out at its limit. */
  linksCut?: boolean;
  /** What the page says about itself; undefined when that could not be read. */
  page?: PageFacts;
  /** Every address the page and its frames asked for from the start of the read until its text was taken, the document included. */
  requests: string[];
  /** The requests of the page and its frames that had brought nothing when its text was taken; see `whyMissing`. Left out by a driver that cannot say. */
  missing?: MissingPart[];
}

/**
 * One browser behind the gateway. A driver opens an address and reports what
 * is there; it decides nothing about what may be opened. That is `Navigator`'s
 * job, before the driver is asked, and the gateway's, for everything the page
 * asks for by itself.
 */
export interface PageDriver {
  readonly browser: BrowserName;
  /** The tool that drives the browser, named in every result. */
  readonly name: "agent-browser" | "playwright";
  read(url: string): Promise<PageCapture>;
  /** Ends this driver's use of the browser and says what became of the browser. */
  close(): Promise<BrowserFate>;
}

/**
 * What became of a browser when its session was closed. `ended`: the browser
 * was navvi's to end and it confirmed the end. `left running`: the browser was
 * not navvi's, navvi only let go of it, and it still answered afterwards.
 * `never started`: navvi asked for a browser and none started. `unknown`: what
 * became of it could not be confirmed.
 */
export type BrowserFate = "ended" | "left running" | "never started" | "unknown";

/**
 * A driver could not start or reach its browser. The message is written for
 * the person running the server. `browser` is what became of the browser the
 * driver was starting, as far as the driver could confirm it; the close receipt
 * repeats it.
 */
export class DriverError extends Error {
  constructor(
    message: string,
    readonly browser: BrowserFate = "unknown",
  ) {
    super(message);
    this.name = "DriverError";
  }
}

export interface DriverOptions {
  /** The gateway's proxy URL. The browser gets no other route. */
  gatewayUrl: string;
  /** Resolves when the browser has asked the gateway for nothing new for a moment; see `Gateway.quiet`. Awaited after a page loads, before its text is taken. */
  quiet: () => Promise<void>;
  /** Whether an address is inside the grant. A driver asks only to stop waiting for a page the gateway has refused; the navigator decides the outcome. */
  granted: (url: string) => boolean;
  /** A page the gateway serves only to a browser that sends loopback requests through it; see `Gateway.loopbackCanaryUrl`. Asked for by a driver that did not start its browser. */
  loopbackCanaryUrl: string;
  headed: boolean;
}
