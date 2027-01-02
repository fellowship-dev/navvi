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
