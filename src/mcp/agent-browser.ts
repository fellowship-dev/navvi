import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { chromiumExecutablePath } from "../browser/launch.js";
import { browserNotDownloadedMessage, type BrowserPins } from "../browser/relaunch.js";
import { DriverError, whyMissing, type BrowserFate, type DriverOptions, type MissingPart, type PageCapture, type PageDriver } from "./driver.js";
import { CANARY_TITLE, CANARY_URL } from "./gateway.js";
import { originOf } from "./grant.js";
import { parsePageContent, READ_PAGE, withoutFragment, withRobotsHeader } from "./page.js";

/**
 * Chromium, driven by the agent-browser CLI (Apache-2.0, pinned in
 * package.json). agent-browser starts the browser, opens the page and reports
 * its status and the requests it made. This file only starts it
 * with the gateway as its proxy and turns its JSON into a `PageCapture`.
 *
 * It uses six agent-browser commands and no other: `open`, `get`,
 * `network requests`, `console`, `eval` and `close`. `eval` is sent the
 * fixed script in `page.ts`, because agent-browser's own `get text` answers
 * with hidden text when a page shows none, and its snapshot gives links in no
 * fixed order; on Chromium's own error page it is sent `ERROR_CODE` instead. A
 * third fixed script, `NOTE_SOCKETS`, is registered for every
 * document, because agent-browser does not list a WebSocket among a page's
 * requests. Nothing a tool caller writes becomes a script or a selector.
 *
 * agent-browser runs with its own empty home directory and a cleaned
 * environment, so a configuration file or a `NO_PROXY` variable on this
 * machine cannot add a route around the gateway. On Linux one thing of the real
 * home is copied into it: the certificate store, see `copyCertificateStore`.
 */

/** Chromium sends loopback requests direct unless its proxy bypass list says otherwise. */
export const LOOPBACK_THROUGH_PROXY = "<-loopback>";
/**
 * The Chromium switches that hold WebRTC to the proxy. WebRTC does not use an
 * HTTP proxy; with these it sends nothing over a route that is not proxied. They
 * can only be given when a browser starts, so a browser navvi did not start
 * must already carry them; see `attach.ts`.
 */
export const WEBRTC_POLICY_SWITCH = "--webrtc-ip-handling-policy";
export const WEBRTC_HELD_ARGS = [`${WEBRTC_POLICY_SWITCH}=disable_non_proxied_udp`, "--force-webrtc-ip-handling-policy"] as const;

/** Chromium switches that leave the proxy as the only route and keep the browser from calling home. */
const CHROMIUM_ARGS = [
  `--proxy-bypass-list=${LOOPBACK_THROUGH_PROXY}`,
  ...WEBRTC_HELD_ARGS,
  "--disable-quic",
  "--disable-background-networking",
  "--disable-component-update",
  "--disable-sync",
  "--no-first-run",
];

/**
 * Where Chromium on Linux looks, under its home, for the certificate
 * authorities this machine's user added. On macOS it asks the keychain,
 * whatever the home is.
 */
const CERTIFICATE_STORE = join(".pki", "nssdb");
/** The certificates, and which of them are trusted. The private keys (`key4.db`) and the list of modules, a smart card's for one (`pkcs11.txt`), stay where they are. */
const CERTIFICATE_FILE = "cert9.db";

/**
 * Copies the certificates of the user's store into the private home. Without
 * them a page the user's own Chromium opens would be refused here. A copy, so
 * nothing the browser does reaches the user's store; without the keys and the
 * modules, so a client certificate of the user's is not there to be used. A
 * store that is missing or cannot be read leaves the browser with the
 * authorities it ships.
 */
async function copyCertificateStore(home: string): Promise<void> {
  if (process.platform !== "linux") return;
  const from = join(homedir(), CERTIFICATE_STORE, CERTIFICATE_FILE);
  const to = join(home, CERTIFICATE_STORE);
  try {
    // Anything but a file, a pipe for one, could hold the start.
    if (!(await stat(from)).isFile()) return;
    await mkdir(to, { recursive: true, mode: 0o700 });
    await copyFile(from, join(to, CERTIFICATE_FILE));
  } catch {
    await rm(to, { recursive: true, force: true }).catch(() => undefined);
  }
}

const COMMAND_TIMEOUT_MS = 60_000;
/** The statuses a browser follows to another address. */
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
/** agent-browser closes an idle browser by itself, so one that outlives its server does not stay. */
export const IDLE_TIMEOUT_MS = 5 * 60_000;
const IDLE_TIMEOUT = `${IDLE_TIMEOUT_MS / 60_000}m`;
/** Where Chromium is when a navigation got no page to show. */
const ERROR_PAGE = "chrome-error:";
/**
 * What Chromium's error page is about, as it names it itself: `net::ERR_CERT_AUTHORITY_INVALID`. No site writes that
 * page. Any other document, should the tab show one by the time this runs, gives nothing.
 */
const ERROR_CODE = `location.href.startsWith("${ERROR_PAGE}") ? String(globalThis.loadTimeDataRaw?.errorCode ?? "") : ""`;

/**
 * agent-browser reports a page's requests and leaves its WebSockets out. This
 * script runs in every document before the page's own and writes the origin of
 * each WebSocket a page or a frame opens to the console, where `console` reads
 * it. The socket is made first, so the origin is the one the browser resolved
 * and an address the browser rejects is not noted; the path and the query stay
 * out of the console. It changes nothing else about `WebSocket`. Like the page
 * script, it runs inside the page: a page can write such a line itself, which
 * only makes its own read `partial`. A worker has no such script.
 */
export const SOCKET_NOTE = "navvi-websocket ";
export const NOTE_SOCKETS = `(() => {
  const note = console.debug.bind(console);
  window.WebSocket = new Proxy(window.WebSocket, {
    construct(target, args, newTarget) {
      const socket = Reflect.construct(target, args, newTarget);
      try { note(${JSON.stringify(SOCKET_NOTE)} + new URL(socket.url).origin); } catch {}
      return socket;
    },
  });
})();
`;

interface Reply {
  success: boolean;
  data: unknown;
  error: string | null;
}

/** Environment variables agent-browser or Chromium would read as configuration. */
function cleanEnvironment(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (/^AGENT_BROWSER_/i.test(name) || /^(https?|all|no)_proxy$/i.test(name)) continue;
    env[name] = value;
  }
  return { ...env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache"), XDG_DATA_HOME: join(home, ".local", "share") };
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * agent-browser keeps this many bytes of a response's headers and counts 48 for each header. It clips the value that
 * does not fit, which fills the budget, and drops every header after it, without saying so.
 */
const HEADERS_KEPT_BYTES = 16 * 1024;
const HEADER_OVERHEAD_BYTES = 48;
/**
 * It clips a header's name at this many bytes, or at the room that is left, and then the value is empty. A clipped
 * name can take the place of a header that has that name, and the budget then looks unspent.
 */
const HEADER_NAME_BYTES = 256;

/** The robots header among the headers agent-browser recorded: undefined when there was none, null when they are not there or not all there. */
export function robotsHeaderIn(headers: unknown): string | undefined | null {
  if (typeof headers !== "object" || headers === null) return null;
  const pairs = Object.entries(headers);
  const kept = pairs.reduce((sum, [name, value]) => sum + HEADER_OVERHEAD_BYTES + Buffer.byteLength(name) + Buffer.byteLength(text(value)), 0);
  if (kept >= HEADERS_KEPT_BYTES - HEADER_OVERHEAD_BYTES || pairs.some(([name]) => Buffer.byteLength(name) >= HEADER_NAME_BYTES)) return null;
  // An empty value may be such a clipped name or a header sent empty. Nothing tells which, so a missing robots header is then not known.
  const clipped = pairs.some(([, value]) => text(value) === "");
  const found = pairs.find(([name]) => name.toLowerCase() === "x-robots-tag");
  return (found === undefined ? "" : text(found[1])) || (clipped ? null : undefined);
}

/**
 * The requests in agent-browser's list that brought nothing (`whyMissing`). `asked` is the address the read opened and
 * `shown` the one that was read. What is listed before the document was asked for is of the page before; the document
 * that was read is not a part of itself, and when its answer is not known the status says so.
 */
export function missingIn(requests: Array<Record<string, unknown>>, asked: string, shown: string): MissingPart[] {
  const isDocument = (request: Record<string, unknown>, url: string) => request.resourceType === "Document" && withoutFragment(text(request.url)) === withoutFragment(url);
  const from = requests.findIndex((request) => isDocument(request, asked));
  return requests.slice(Math.max(from, 0)).flatMap((request) => {
    if (isDocument(request, shown)) return [];
    const why = whyMissing({ type: text(request.resourceType), status: typeof request.status === "number" ? request.status : undefined, error: text(request.error) || undefined });
    return why === undefined ? [] : [{ url: text(request.url), why }];
  });
}

const NETWORK_REQUESTS = ["network", "requests"];

function listed(answer: unknown): Array<Record<string, unknown>> {
  const { requests } = record(answer);
  return Array.isArray(requests) ? requests.map(record) : [];
}

export async function startAgentBrowser(options: DriverOptions, pins: BrowserPins): Promise<PageDriver> {
  const executable = chromiumExecutablePath();
  if (!executable || !existsSync(executable)) throw new DriverError(browserNotDownloadedMessage("chromium", pins), "never started");
  const cli = join(dirname(createRequire(import.meta.url).resolve("agent-browser/package.json")), "bin", "agent-browser.js");
  // agent-browser keeps a socket under its home, and a socket path has about a hundred bytes: on macOS the
  // temporary directory alone takes half of them. The home is this server's own, so a short fixed name is unique.
  const home = await mkdtemp(join(tmpdir(), "nv-"));
  const socketsScript = join(home, "sockets.js");
  try {
    await writeFile(socketsScript, NOTE_SOCKETS);
    await copyCertificateStore(home);
  } catch (error) {
    await rm(home, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  const env = cleanEnvironment(home);
  const session = "navvi";
  // Every command carries the launch settings, so a browser agent-browser has to start again starts behind the gateway too.
  const settings = [
    "--session", session,
    "--json",
    "--executable-path", executable,
    "--proxy", options.gatewayUrl,
    "--args", CHROMIUM_ARGS.join("\n"),
    "--idle-timeout", IDLE_TIMEOUT,
    "--init-script", socketsScript,
    ...(options.headed ? ["--headed"] : []),
  ];

  function run(command: string[], input?: string): Promise<Reply | Reply[]> {
    return new Promise((done, failed) => {
      const child = spawn(process.execPath, [cli, ...settings, ...command], { cwd: home, env, stdio: ["pipe", "pipe", "pipe"] });
      // A child that ended without reading it has said why, or gives no answer.
      child.stdin.on("error", () => undefined);
      child.stdin.end(input);
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      const timer = setTimeout(() => child.kill("SIGKILL"), COMMAND_TIMEOUT_MS);
      child.on("error", (error) => {
        clearTimeout(timer);
        failed(new DriverError(`agent-browser did not start: ${error.message}`));
      });
      child.on("close", () => {
        clearTimeout(timer);
        try {
          done(JSON.parse(stdout) as Reply | Reply[]);
        } catch {
          failed(new DriverError(`agent-browser ${command[0]} gave no answer: ${(stderr || stdout).trim().slice(0, 300) || "no output"}`));
        }
      });
    });
  }

  async function one(command: string[]): Promise<Reply> {
    const reply = await run(command);
    if (Array.isArray(reply)) throw new DriverError(`agent-browser ${command[0]} answered with a list`);
    return reply;
  }

  /** Several commands, each sent as soon as the one before is answered, by one process: what each answered, in order. */
  async function inOneGo(commands: string[][]): Promise<unknown[]> {
    const replies = await run(["batch"], JSON.stringify(commands));
    if (!Array.isArray(replies)) throw new DriverError(`agent-browser batch gave no list: ${replies.error ?? "no reason given"}`);
    return replies.map((reply) => record(reply).result);
  }

  async function close(): Promise<BrowserFate> {
    const reply = await one(["close"]).catch(() => undefined);
    await rm(home, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
    // Only agent-browser's own word counts as the end of the browser.
    return reply?.success === true ? "ended" : "unknown";
  }

  // The browser must show the page only the gateway serves before it is given anything else.
  const canary = await one(["open", CANARY_URL]).catch(async (error: unknown) => {
    const fate = await close();
    throw error instanceof DriverError ? new DriverError(error.message, fate) : error;
  });
  if (!canary.success || text(record(canary.data).title) !== CANARY_TITLE) {
    const fate = await close();
    throw new DriverError(`Chromium did not start behind the gateway, so nothing was opened: ${canary.error ?? "the gateway's page did not load"}`, fate);
  }

  /** The requests agent-browser recorded since they were last cleared. */
  async function recorded(): Promise<Array<Record<string, unknown>>> {
    return listed((await one(NETWORK_REQUESTS)).data);
  }

  /**
   * The last document the browser asked for. After a load that failed, or behind Chromium's own error page, it is
   * the address the tab was sent to. agent-browser does not say which frame a request belongs to, so a frame the
   * page added after sending the tab on would be taken for it.
   */
  function lastDocument(requests: Array<Record<string, unknown>>): Record<string, unknown> | undefined {
    return requests.filter((request) => request.resourceType === "Document").at(-1);
  }

  /** The origins of the WebSockets the page and its frames opened since the console was last cleared. */
  async function sockets(): Promise<string[]> {
    const messages = record((await one(["console"])).data).messages;
    return (Array.isArray(messages) ? messages : []).map((message) => text(record(message).text)).filter((line) => line.startsWith(SOCKET_NOTE)).map((line) => line.slice(SOCKET_NOTE.length));
  }

  /** Every address the page asked for: the requests agent-browser lists, and the WebSockets it does not. */
  async function asked(requests: Array<Record<string, unknown>>): Promise<string[]> {
    return [...requests.map((request) => text(request.url)).filter(Boolean), ...(await sockets())];
  }

  async function read(url: string): Promise<PageCapture> {
    await one(["network", "requests", "--clear"]);
    await one(["console", "--clear"]);
    const opened = await one(["open", url]);
    if (!opened.success) {
      const requests = await recorded();
      const shown = text(record((await one(["get", "url"])).data).url);
      // A failed load leaves Chromium on its own error page; the document it asked for is the address that matters.
      const last = lastDocument(requests);
      return {
        url: originOf(shown) !== null ? shown : text(last?.url) || url,
        status: null,
        failure: opened.error ?? "the page did not load",
        title: "",
        text: "",
        links: [],
        requests: await asked(requests),
      };
    }
    // What the page starts as it loads (a script's request, a refresh to another address) has been asked for before the text is taken.
    await options.quiet();
    // The list of requests is the instant the text is taken at: the text is asked for as soon as the list is there.
    const [atText, taken] = await inOneGo([NETWORK_REQUESTS, ["eval", READ_PAGE]]);
    // Without the list nothing is known of the page's parts, and nothing may pass for "all came".
    if (!Array.isArray(record(atText).requests)) throw new DriverError("agent-browser did not list the page's requests");
    // One evaluation gives the address, the title, the text and the links, so they are of one document.
    const content = parsePageContent(record(taken).result);
    // Asked for after the text was taken, so the list covers the whole read.
    const requests = await recorded();
    const shown = originOf(content.url) !== null ? content.url : text(record((await one(["get", "url"])).data).url);
    if (shown.startsWith(ERROR_PAGE)) {
      // The page sent the tab on (a refresh, a script, a form) and Chromium shows its own error page for the answer.
      // As after a failed load, the document it asked for is the address that matters, and nothing of the error page is the page's.
      const last = lastDocument(requests);
      const code = /^(?:net::)?ERR_[A-Z0-9_]+$/.exec(text(record((await one(["eval", ERROR_CODE])).data).result))?.[0];
      return {
        url: text(last?.url) || url,
        // A status here could be a frame's, and no page of the site is showing: the read has failed whatever it was.
        status: null,
        failure: `the browser showed its own error page${code === undefined ? "" : `: ${code}`}`,
        title: "",
        text: "",
        links: [],
        requests: await asked(requests),
      };
    }
    // The status is the one of the document that was read. agent-browser does not say which frame a request
    // belongs to, so the page's own document is the first one that was not a redirect (a status that makes a
    // browser go elsewhere; a 300 or a 304 does not): a frame's comes later.
    // When that is not the address that was read (the page changed it without loading), or a second document
    // was asked for at that address, the status is not known.
    const documents = requests.filter((request) => request.resourceType === "Document");
    const landed = documents.find((request) => typeof request.status !== "number" || !REDIRECTS.has(request.status));
    const isRead = (request: Record<string, unknown>) => withoutFragment(text(request.url)) === withoutFragment(shown);
    const document = landed !== undefined && isRead(landed) && documents.filter(isRead).length === 1 ? landed : undefined;
    return {
      url: shown || url,
      status: typeof document?.status === "number" ? document.status : null,
      title: content.title,
      text: content.text,
      textCut: content.textCut,
      links: content.links,
      linksCut: content.linksCut,
      ...withRobotsHeader(content.page, robotsHeaderIn(document?.responseHeaders)),
      requests: await asked(requests),
      missing: missingIn(listed(atText), url, shown),
    };
  }

  return { browser: "chromium", name: "agent-browser", read, close };
}
