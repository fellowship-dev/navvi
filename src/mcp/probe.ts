import { randomUUID } from "node:crypto";
import { connectDevTools } from "./attach.js";
import { PROBE_TEXT, PROBE_URL } from "./gateway.js";
import { ProviderError, type CloseCause, type LaunchRequest, type Provider } from "./provider.js";

/**
 * What a provider can do beyond reading a page, found out by trying it on live
 * sessions. Nothing here is written down by hand: a provider that changes is
 * reported as it is now.
 *
 * - `reconnect`: after the connection to a session drops, a new connection by
 *   the session's id finds the tab that was left there. `unsupported` when the
 *   provider has no `reconnect` operation or gives no DevTools endpoint; `no`
 *   when it has one and the tab was gone.
 * - `persistence`: what one session stored is there in the next. A cookie is
 *   stored in one session, the session is closed, and a second session is asked
 *   for it.
 */
export interface Capabilities {
  reconnect: "yes" | "no" | "unsupported";
  persistence: "yes" | "no";
}

const PROBE: CloseCause = { by: "navvi", reason: "the capability probe was done" };

/** The cookie the gateway's probe page says the browser sent. */
function cookieSeen(text: string): string {
  const at = text.indexOf(PROBE_TEXT);
  return at < 0 ? "" : (text.slice(at + PROBE_TEXT.length).trim().split(/\s/)[0] ?? "");
}

async function persistence(provider: Provider, request: LaunchRequest): Promise<Capabilities["persistence"]> {
  const marker = randomUUID();
  const first = await provider.launch(request);
  try {
    const driver = await first.ready();
    await driver.read(`${PROBE_URL}?set=${marker}`);
    // A browser that does not keep a cookie inside one session would make every provider look the same.
    if (cookieSeen((await driver.read(PROBE_URL)).text) !== marker) throw new ProviderError(`${provider.name}: the probe's cookie was not kept inside one session, so persistence cannot be told`);
  } finally {
    await first.close(PROBE);
  }
  const second = await provider.launch(request);
  try {
    return cookieSeen((await (await second.ready()).read(PROBE_URL)).text) === marker ? "yes" : "no";
  } finally {
    await second.close(PROBE);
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
    const again = await provider.reconnect(session.id, request);
    try {
      return again.endpoint !== null && (await tabs(again.endpoint, { shut: marker })).includes(marker) ? "yes" : "no";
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
  return { reconnect: await reconnect(provider, request), persistence: await persistence(provider, request) };
}
