import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { chromiumExecutablePath } from "../browser/launch.js";
import { browserNotDownloadedMessage, type BrowserPins } from "../browser/relaunch.js";
import { DriverError, type DriverOptions, type PageCapture, type PageDriver } from "./driver.js";
import { CANARY_TITLE, CANARY_URL } from "./gateway.js";
import { originOf } from "./grant.js";
import { parsePageContent, READ_PAGE, withoutFragment } from "./page.js";

/**
 * Chromium, driven by the agent-browser CLI (Apache-2.0, pinned in
 * package.json). agent-browser starts the browser, opens the page and reports
 * its status and the requests it made. This file only starts it
 * with the gateway as its proxy and turns its JSON into a `PageCapture`.
 *
 * It uses five agent-browser commands and no other: `open`, `get`,
 * `network requests`, `eval` and `close`. `eval` is sent one script, the fixed
 * one in `page.ts`, because agent-browser's own `get text` answers with hidden
 * text when a page shows none, and its snapshot gives links in no fixed order.
 * Nothing a tool caller writes becomes a script or a selector.
 *
 * agent-browser runs with its own empty home directory and a cleaned
 * environment, so a configuration file or a `NO_PROXY` variable on this
 * machine cannot add a route around the gateway.
 */

/** Chromium switches that leave the proxy as the only route and keep the browser from calling home. */
const CHROMIUM_ARGS = [
  // Chromium sends loopback requests direct unless told otherwise.
  "--proxy-bypass-list=<-loopback>",
  // WebRTC does not use an HTTP proxy; without a proxied route it sends nothing.
  "--webrtc-ip-handling-policy=disable_non_proxied_udp",
  "--force-webrtc-ip-handling-policy",
  "--disable-quic",
  "--disable-background-networking",
  "--disable-component-update",
  "--disable-sync",
  "--no-first-run",
];

const COMMAND_TIMEOUT_MS = 60_000;
/** The statuses a browser follows to another address. */
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
/** agent-browser closes an idle browser by itself, so one that outlives its server does not stay. */
const IDLE_TIMEOUT = "5m";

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

export async function startAgentBrowser(options: DriverOptions, pins: BrowserPins): Promise<PageDriver> {
  const executable = chromiumExecutablePath();
  if (!executable || !existsSync(executable)) throw new DriverError(browserNotDownloadedMessage("chromium", pins));
  const cli = join(dirname(createRequire(import.meta.url).resolve("agent-browser/package.json")), "bin", "agent-browser.js");
  // agent-browser keeps a socket under its home, and a socket path has about a hundred bytes: on macOS the
  // temporary directory alone takes half of them. The home is this server's own, so a short fixed name is unique.
  const home = await mkdtemp(join(tmpdir(), "nv-"));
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
    ...(options.headed ? ["--headed"] : []),
  ];

  function run(command: string[]): Promise<Reply | Reply[]> {
    return new Promise((done, failed) => {
      const child = spawn(process.execPath, [cli, ...settings, ...command], { cwd: home, env, stdio: ["ignore", "pipe", "pipe"] });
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

  async function close(): Promise<void> {
    await one(["close"]).catch(() => undefined);
    await rm(home, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }

  // The browser must show the page only the gateway serves before it is given anything else.
  const canary = await one(["open", CANARY_URL]).catch(async (error: unknown) => {
    await close();
    throw error;
  });
  if (!canary.success || text(record(canary.data).title) !== CANARY_TITLE) {
    await close();
    throw new DriverError(`Chromium did not start behind the gateway, so nothing was opened: ${canary.error ?? "the gateway's page did not load"}`);
  }

  /** The requests agent-browser recorded since they were last cleared. */
  async function recorded(): Promise<Array<Record<string, unknown>>> {
    const asked = record((await one(["network", "requests"])).data).requests;
    return Array.isArray(asked) ? asked.map(record) : [];
  }

  async function read(url: string): Promise<PageCapture> {
    await one(["network", "requests", "--clear"]);
    const opened = await one(["open", url]);
    if (!opened.success) {
      const requests = await recorded();
      const shown = text(record((await one(["get", "url"])).data).url);
      // A failed load leaves Chromium on its own error page; the document it asked for is the address that matters.
      const last = requests.filter((request) => request.resourceType === "Document").at(-1);
      return {
        url: originOf(shown) !== null ? shown : text(last?.url) || url,
        status: null,
        failure: opened.error ?? "the page did not load",
        title: "",
        text: "",
        links: [],
        requests: requests.map((request) => text(request.url)).filter(Boolean),
      };
    }
    // One evaluation gives the address, the title, the text and the links, so they are of one document.
    const content = parsePageContent(record((await one(["eval", READ_PAGE])).data).result);
    // Asked for after the text was taken, so the list covers the whole read.
    const requests = await recorded();
    const shown = originOf(content.url) !== null ? content.url : text(record((await one(["get", "url"])).data).url);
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
      requests: requests.map((request) => text(request.url)).filter(Boolean),
    };
  }

  return { browser: "chromium", name: "agent-browser", read, close };
}
