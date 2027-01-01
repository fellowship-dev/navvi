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

/**
 * Chromium, driven by the agent-browser CLI (Apache-2.0, pinned in
 * package.json). agent-browser opens the page and reads it: the title, the
 * visible text, the links of its accessibility snapshot and the requests the
 * page made. This file only starts it with the gateway as its proxy and turns
 * its JSON into a `PageCapture`.
 *
 * It uses six agent-browser commands and no other: `open`, `get`, `snapshot`,
 * `batch`, `network requests` and `close`. It never calls `eval`, and nothing
 * a tool caller writes becomes a selector: the only selectors are `body`,
 * `base[href]` and the references agent-browser itself issued.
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
/** agent-browser closes an idle browser by itself, so one that outlives its server does not stay. */
const IDLE_TIMEOUT = "5m";
const MAX_LINKS = 500;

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

  async function read(url: string): Promise<PageCapture> {
    await one(["network", "requests", "--clear"]);
    const opened = await one(["open", url]);
    const failure = opened.success ? undefined : (opened.error ?? "the page did not load");

    const asked = record((await one(["network", "requests"])).data).requests;
    const requests = Array.isArray(asked) ? asked.map(record) : [];
    const documents = requests.filter((request) => request.resourceType === "Document");
    const last = documents.at(-1);
    const shown = text(record((await one(["get", "url"])).data).url);
    // A failed load leaves Chromium on its own error page; the document it asked for is the address that matters.
    const finalUrl = /^https?:/.test(shown) ? shown : text(last?.url) || url;
    const document = [...documents].reverse().find((request) => text(request.url) === finalUrl) ?? last;
    const status = typeof document?.status === "number" ? document.status : null;
    const capture: PageCapture = { url: finalUrl, status, failure, title: "", text: "", links: [], requests: requests.map((request) => text(request.url)).filter(Boolean) };
    if (failure !== undefined) return capture;

    capture.title = text(record((await one(["get", "title"])).data).title);
    const snapshot = record((await one(["snapshot"])).data);
    // agent-browser's `get text` answers with hidden text when a page shows none, and its snapshot of
    // such a page has no node. A page with nothing to see has no visible text, whatever its markup holds.
    const showsSomething = /^\s*- /m.test(text(snapshot.snapshot));
    capture.text = showsSomething ? text(record((await one(["get", "text", "body"])).data).text) : "";

    const refs = record(snapshot.refs);
    const links = Object.entries(refs)
      // A reference is only ever written into a command in the form agent-browser issues it.
      .filter(([ref, node]) => /^e\d+$/.test(ref) && record(node).role === "link")
      .slice(0, MAX_LINKS);
    if (links.length === 0) return capture;
    // The page's own <base>, when it has one, is what its relative links are relative to.
    let base = finalUrl;
    if (Number(record((await one(["get", "count", "base[href]"])).data).count) > 0) {
      try {
        base = new URL(text(record((await one(["get", "attr", "base[href]", "href"])).data).value), finalUrl).href;
      } catch {
        // A <base> that is not a URL changes nothing.
      }
    }
    const answers = await run(["batch", ...links.map(([ref]) => `get attr @${ref} href`)]);
    if (!Array.isArray(answers) || answers.length !== links.length) throw new DriverError("agent-browser batch did not answer every command");
    links.forEach(([, node], index) => {
      const answer = answers[index];
      const href = answer?.success ? text(record((answer as unknown as { result: unknown }).result).value) : "";
      if (!href) return;
      try {
        capture.links.push({ text: text(record(node).name), url: new URL(href, base).href });
      } catch {
        // Not an address; not a link anyone can follow.
      }
    });
    return capture;
  }

  return { browser: "chromium", name: "agent-browser", read, close };
}
