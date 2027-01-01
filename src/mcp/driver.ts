import type { BrowserName } from "../input/schema.js";

/** What a driver saw of one page. Everything in it comes from the page and is untrusted. */
export interface PageCapture {
  /** The address of the document the browser ended on, after any redirect. */
  url: string;
  /** The HTTP status of that document; null when the browser could not say. */
  status: number | null;
  /** Why the browser could not load the page, in its own words; undefined when it loaded. */
  failure?: string | undefined;
  title: string;
  /** The text a person would see. */
  text: string;
  /** Links in the order the page gives them, each with its address resolved against the page. */
  links: Array<{ text: string; url: string }>;
  /** Every address the page asked for while it loaded, the document included. */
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
  close(): Promise<void>;
}

/** A driver could not start or reach its browser. The message is written for the person running the server. */
export class DriverError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DriverError";
  }
}

export interface DriverOptions {
  /** The gateway's proxy URL. The browser gets no other route. */
  gatewayUrl: string;
  headed: boolean;
}
