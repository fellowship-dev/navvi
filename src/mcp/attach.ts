import { chromium, type Browser, type BrowserContext } from "playwright";
import type { BrowserName } from "../input/schema.js";
import { LOOPBACK_THROUGH_PROXY, NOTE_SOCKETS, SOCKET_NOTE, WEBRTC_HELD_ARGS, WEBRTC_POLICY_SWITCH } from "./agent-browser.js";
import { DriverError, type BrowserFate, type DriverOptions, type PageDriver } from "./driver.js";
import { CANARY_URL } from "./gateway.js";
import { drivePage, showsCanary } from "./playwright.js";

/**
 * The attach seam: reading through a browser navvi did not start, given its
 * DevTools endpoint. The grant has to hold on that browser exactly as on one
 * navvi starts, and navvi could not choose how it was started. So:
 *
 * - navvi reads in a browser context of its own, made with the gateway as its
 *   proxy and loopback sent through it. Nothing is read in a context or a tab
 *   that was already there.
 * - Before any page, that context must show the two pages only the gateway
 *   serves: one by name, one at the gateway's loopback address. That is the
 *   proof, on this browser, that its requests reach the gateway, loopback
 *   included. A browser that cannot reach the gateway (one on another machine)
 *   fails here.
 * - WebRTC does not use an HTTP proxy, and the switches that hold it can only
 *   be given when a browser starts. navvi reads the command line the browser
 *   reports and attaches only when they are on it.
 *
 * When any of the three fails navvi does not attach: the error says which, and
 * nothing is read. Closing ends navvi's context and its connection. The browser
 * is never ended here; it is not navvi's.
 *
 * Only a browser that speaks the DevTools protocol can be attached. Chromium
 * does. Camoufox is Firefox and does not.
 */
export const ATTACHABLE_BROWSERS: readonly BrowserName[] = ["chromium"];

const CONNECT_TIMEOUT_MS = 15_000;
const STILL_THERE_TIMEOUT_MS = 2_000;

/** An endpoint as it may be printed: scheme, host and port. A path or a query can carry a key. */
export function endpointName(endpoint: string): string {
  try {
    const url = new URL(endpoint);
    return `${url.protocol}//${url.host}`;
  } catch {
    return "an address that is not a URL";
  }
}

const firstLine = (error: unknown): string => (error instanceof Error ? (error.message.split("\n")[0] ?? error.message) : String(error));

/** A DevTools connection to a browser that is already running. Throws a `DriverError` when nothing answers; nothing is started in its place. */
export async function connectDevTools(endpoint: string): Promise<Browser> {
  try {
    return await chromium.connectOverCDP(endpoint, { timeout: CONNECT_TIMEOUT_MS });
  } catch (error) {
    throw new DriverError(`no browser answered at the DevTools endpoint ${endpointName(endpoint)}, and no other browser was started in its place: ${firstLine(error)}`);
  }
}

/** The command line the browser says it was started with; null when it does not say. */
async function commandLine(browser: Browser): Promise<string | null> {
  const session = await browser.newBrowserCDPSession();
  try {
    const info = (await session.send("SystemInfo.getInfo")) as { commandLine?: string };
    if (typeof info.commandLine === "string" && info.commandLine !== "") return info.commandLine;
  } catch {
    // Some browsers do not answer this one; the next asks the same thing another way.
  }
  try {
    const answer = (await session.send("Browser.getBrowserCommandLine")) as { arguments?: string[] };
    return Array.isArray(answer.arguments) && answer.arguments.length > 0 ? answer.arguments.join(" ") : null;
  } catch {
    return null;
  } finally {
    await session.detach().catch(() => undefined);
  }
}

/** Which of the switches that hold WebRTC to the proxy are not in force on this command line. */
export function webRtcNotHeld(line: string): string[] {
  const words = line.split(/\s+/);
  // A switch given twice counts as its last value.
  const policy = words.filter((word) => word === WEBRTC_POLICY_SWITCH || word.startsWith(`${WEBRTC_POLICY_SWITCH}=`)).at(-1);
  return WEBRTC_HELD_ARGS.filter((arg) => (arg.startsWith(`${WEBRTC_POLICY_SWITCH}=`) ? policy !== arg : !words.includes(arg)));
}

/** Whether a browser still answers at the endpoint: it says which browser it is. */
async function stillAnswers(endpoint: string): Promise<boolean> {
  try {
    const url = new URL(endpoint);
    const answer = await fetch(`http://${url.host}/json/version`, { signal: AbortSignal.timeout(STILL_THERE_TIMEOUT_MS) });
    return answer.ok && typeof ((await answer.json()) as { Browser?: unknown }).Browser === "string";
  } catch {
    return false;
  }
}

/** A driver for the browser at `endpoint`, held to the gateway. Throws a `DriverError`, and reads nothing, when the browser cannot be reached or cannot be held. */
export async function attach(endpoint: string, options: DriverOptions): Promise<PageDriver> {
  const browser = await connectDevTools(endpoint);
  let context: BrowserContext | undefined;
  /** Lets go of the browser: navvi's context and its connection, nothing else. */
  const release = async (): Promise<void> => {
    await context?.close().catch(() => undefined);
    await browser.close().catch(() => undefined);
  };
  try {
    const line = await commandLine(browser);
    if (line === null) throw new Error("the browser does not report how it was started, so navvi cannot tell that WebRTC is held to the proxy");
    const missing = webRtcNotHeld(line);
    if (missing.length > 0) throw new Error(`the browser was started without ${missing.join(" and ")}, so a page could reach other addresses over WebRTC`);
    context = await browser.newContext({ proxy: { server: options.gatewayUrl, bypass: LOOPBACK_THROUGH_PROXY } });
    // The same fixed script as for a Chromium navvi starts: it notes the origin of each WebSocket a page or a frame opens.
    await context.addInitScript(NOTE_SOCKETS);
    const page = await context.newPage();
    await showsCanary(page, CANARY_URL).catch((error: unknown) => {
      throw new Error(`the browser cannot reach navvi's gateway at ${options.gatewayUrl}, so its requests cannot be held to the grant (${firstLine(error)})`);
    });
    await showsCanary(page, options.loopbackCanaryUrl).catch((error: unknown) => {
      throw new Error(`the browser sends loopback requests around navvi's gateway (${firstLine(error)})`);
    });
    const close = async (): Promise<BrowserFate> => {
      await release();
      return (await stillAnswers(endpoint)) ? "left running" : "unknown";
    };
    return drivePage(page, options, { browser: "chromium", close, socketNote: SOCKET_NOTE });
  } catch (error) {
    await release();
    throw new DriverError(`navvi did not attach to the browser at ${endpointName(endpoint)}, and nothing was opened: ${firstLine(error)}`);
  }
}
