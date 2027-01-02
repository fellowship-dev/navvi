import { randomUUID } from "node:crypto";
import { connectDevTools } from "./attach.js";
import { PROBE_TEXT, PROBE_URL } from "./gateway.js";
import { ProviderError, type CloseCause, type CloseReceipt, type HostRequest, type HostedProvider, type LaunchRequest, type Provider, type ProviderSession } from "./provider.js";

/**
 * What a provider can do beyond reading a page, found out by trying it on live
 * sessions. Nothing here is written down by hand: a provider that changes is
 * reported as it is now.
 *
 * - `reconnect`: after the connection to a session drops, a new connection by
 *   the session's id gives a session that is ready and finds the tab that was
 *   left there. `unsupported` when the provider has no `reconnect` operation or
 *   gives no DevTools endpoint; `no` when it has one and the reconnect failed,
 *   the session did not become ready, or the tab was gone.
 * - `persistence`: what one session stored is there in the next. A cookie is
 *   stored in one session, the session is closed, and a second session is asked
 *   for it.
 *
 * A probe that could not look does not answer: when a probe page is not read,
 * `probe` throws and no capability is reported.
 */
export interface Capabilities {
  reconnect: "yes" | "no" | "unsupported";
  persistence: "yes" | "no";
}

const PROBE: CloseCause = { by: "navvi", reason: "the capability probe was done" };

/** What one session of a probe gives: a way to read an address, and its close. */
interface ProbeSession {
  read(url: string): Promise<{ text: string; failure?: string | undefined }>;
  close(): Promise<unknown>;
}

/** The cookie the gateway's probe page says the browser sent. Throws when the answer is not that page: a read that failed says nothing about the browser. */
function cookieSeen(name: string, page: { text: string; failure?: string | undefined }): string {
  const at = page.text.indexOf(PROBE_TEXT);
  if (page.failure !== undefined || at < 0) throw new ProviderError(`${name}: the probe's page was not read (${page.failure ?? "its text was not in the answer"}), so persistence cannot be told`);
  return page.text.slice(at + PROBE_TEXT.length).trim().split(/\s/)[0] ?? "";
}

/** Stores a cookie in one session, closes it, and asks a second session for the cookie. `open` asks the provider for a session and waits until it is ready. */
async function persistence(name: string, open: () => Promise<ProbeSession>): Promise<Capabilities["persistence"]> {
  const marker = randomUUID();
  const first = await open();
  try {
    cookieSeen(name, await first.read(`${PROBE_URL}?set=${marker}`));
    // A browser that does not keep a cookie inside one session would make every provider look the same.
    if (cookieSeen(name, await first.read(PROBE_URL)) !== marker) throw new ProviderError(`${name}: the probe's cookie was not kept inside one session, so persistence cannot be told`);
  } finally {
    await first.close();
  }
  const second = await open();
  try {
    return cookieSeen(name, await second.read(PROBE_URL)) === marker ? "yes" : "no";
  } finally {
    await second.close();
  }
}

/** A session of a provider that gives a browser, read through its driver. A session that does not become ready is closed before the failure is passed on. */
async function driven(provider: Provider, request: LaunchRequest): Promise<ProbeSession> {
  const session = await provider.launch(request);
  try {
    const driver = await session.ready();
    return { read: (url) => driver.read(url), close: () => session.close(PROBE) };
  } catch (error) {
    await session.close(PROBE);
    throw error;
  }
}

/** Throws when a machine the probe started was not confirmed ended: a capability is not reported over a machine that may still be running, and its receipt says how to stop it. */
function confirmed(receipt: CloseReceipt, before = ""): void {
  if (receipt.browser !== "ended") throw new ProviderError(`${receipt.provider}: ${before}a machine the probe started was not confirmed ended (${receipt.reason})`);
}

/** A session of a provider that hosts navvi, read through its tool: the only thing such a session gives. */
async function hosted(provider: HostedProvider, request: HostRequest): Promise<ProbeSession> {
  const session = await provider.launch(request);
  try {
    const navvi = await session.ready();
    return {
      read: async (url) => {
        const result = await navvi.navigate({ operation: "read", url });
        return { text: result.text ?? "", failure: result.text === undefined ? (result.reason ?? result.outcome) : undefined };
      },
      close: async () => void confirmed(await session.close(PROBE)),
    };
  } catch (error) {
    // The machine is closed before the failure is passed on, and a close that was not confirmed is said with it.
    const receipt = await session.close(PROBE);
    const why = error instanceof Error ? error.message : String(error);
    confirmed(receipt, `${why}; and `);
    throw error;
  }
}

/**
 * One DevTools connection to the browser at `endpoint`: opens a tab at `open`
 * when given, closes the tabs at `shut` when given, and answers with the
 * addresses of the tabs it found in between.
 */
async function tabs(endpoint: string, change: { open?: string; shut?: string } = {}): Promise<string[]> {
  const browser = await connectDevTools(endpoint);
  try {
    const session = await browser.newBrowserCDPSession();
    if (change.open !== undefined) await session.send("Target.createTarget", { url: change.open });
    const { targetInfos } = (await session.send("Target.getTargets")) as { targetInfos: Array<{ targetId: string; type: string; url: string }> };
    const pages = targetInfos.filter((target) => target.type === "page");
    for (const target of pages) {
      if (target.url === change.shut) await session.send("Target.closeTarget", { targetId: target.targetId }).catch(() => undefined);
    }
    return pages.map((target) => target.url);
  } finally {
    // Ends the connection only: the browser is not this probe's.
    await browser.close().catch(() => undefined);
  }
}

async function reconnect(provider: Provider, request: LaunchRequest): Promise<Capabilities["reconnect"]> {
  if (provider.reconnect === undefined) return "unsupported";
  // An empty tab that asks no server for anything, named so it can be found again.
  const marker = `about:blank#navvi-probe-${randomUUID()}`;
  const session = await provider.launch(request);
  try {
    if (session.endpoint === null) return "unsupported";
    await session.ready();
    if (!(await tabs(session.endpoint, { open: marker })).includes(marker)) throw new ProviderError(`${provider.name}: the probe's tab was not there on the connection that opened it, so reconnect cannot be told`);
    let again: ProviderSession;
    try {
      again = await provider.reconnect(session.id, request);
    } catch {
      return "no";
    }
    try {
      // Reconnected means a session that is ready, not one that was handed back.
      const ready = await again.ready().then(
        () => true,
        () => false,
      );
      return ready && again.endpoint !== null && (await tabs(again.endpoint, { shut: marker })).includes(marker) ? "yes" : "no";
    } finally {
      if (again !== session) await again.close(PROBE);
    }
  } finally {
    // The probe's tab does not stay in a browser that is not the probe's.
    if (session.endpoint !== null) await tabs(session.endpoint, { shut: marker }).catch(() => undefined);
    await session.close(PROBE);
  }
}

/** Launches sessions with `provider` and reports what it could do. Every session the probe opens is closed. */
export async function probe(provider: Provider, request: LaunchRequest): Promise<Capabilities> {
  return { reconnect: await reconnect(provider, request), persistence: await persistence(provider.name, () => driven(provider, request)) };
}

/**
 * The same questions for a provider that hosts navvi beside the browser. It
 * has no `reconnect` operation and gives no DevTools endpoint, which is
 * `unsupported`. Persistence is asked through the tool: the navvi on each
 * machine is started with the probe page's origin as its grant, and its
 * gateway serves that page. Every machine the probe starts is closed.
 */
export async function probeHosted(provider: HostedProvider, named: Pick<HostRequest, "browser" | "account"> & { log?: HostRequest["log"] }): Promise<Capabilities> {
  const request: HostRequest = { browser: named.browser, account: named.account, log: named.log ?? (() => undefined), allowOrigins: [new URL(PROBE_URL).origin], allowPrivateHosts: [] };
  return { reconnect: "unsupported", persistence: await persistence(provider.name, () => hosted(provider, request)) };
}
