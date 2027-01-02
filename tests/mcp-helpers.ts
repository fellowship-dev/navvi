import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { main } from "../bin/cli.js";
import { chromiumExecutablePath } from "../src/browser/launch.js";
import { WEBRTC_HELD_ARGS } from "../src/mcp/agent-browser.js";
import { attach, ATTACHABLE_BROWSERS } from "../src/mcp/attach.js";
import type { PageDriver } from "../src/mcp/driver.js";
import { sessionOf, type Provider, type ProviderSession } from "../src/mcp/provider.js";

/** Shared by `mcp.test.ts` and `provider.test.ts`. Not a test file: importing one test file from another runs its suite twice. */

export const REPO = resolve(import.meta.dirname, "..");
export const html = (title: string, body: string) => `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;

export interface Site {
  origin: string;
  /** `METHOD path` of every request that reached this server. */
  seen: string[];
  close(): Promise<void>;
}

export async function listen(handler: http.RequestListener, onUpgrade?: (url: string) => void): Promise<Site> {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    handler(req, res);
  });
  server.on("upgrade", (req, socket) => {
    seen.push(`UPGRADE ${req.url}`);
    onUpgrade?.(req.url ?? "");
    socket.destroy();
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    seen,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

/** A port nothing listens on. */
export async function deadOrigin(): Promise<string> {
  const server = net.createServer();
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((done) => server.close(() => done()));
  return `http://127.0.0.1:${port}`;
}

/** Runs the `navvi` command in this process, with a stdin that has ended. */
export async function cli(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (chunk) => (out += chunk));
  stderr.on("data", (chunk) => (err += chunk));
  const stdin = new PassThrough();
  stdin.end();
  const code = await main(argv, { stdin, stdout, stderr, env: {}, cwd: REPO });
  return { code, stdout: out, stderr: err };
}

/** A session around a driver a test made, for a `Navigator` that is tested without a provider. */
export function fakeSession(driver: PageDriver): ProviderSession {
  return sessionOf({ id: "fake-1", provider: "fake", account: null, endpoint: null, expiry: { idleMs: null, leaseMs: null }, starting: Promise.resolve(driver) });
}

// ------------------------------------------------ the test-remote fixture

/** A Chromium this test started by itself, the way a provider would: navvi did not launch it and is only given its DevTools endpoint. */
export interface RemoteChromium {
  /** `http://127.0.0.1:<port>`. */
  endpoint: string;
  pid: number;
  /** Whether the process is still there. */
  alive(): boolean;
  stop(): Promise<void>;
}

/**
 * Starts Chromium with a remote-debugging port on loopback. `heldWebRtc: false`
 * leaves out the switches that hold WebRTC to a proxy, which only a browser's
 * starter can give.
 */
export async function startRemoteChromium(spec: { heldWebRtc?: boolean } = {}): Promise<RemoteChromium> {
  const profile = await mkdtemp(join(tmpdir(), "navvi-remote-"));
  const args = [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--disable-background-networking",
    "--disable-component-update",
    // CI runners and containers do not allow Chromium's own sandbox.
    "--no-sandbox",
    ...(spec.heldWebRtc === false ? [] : WEBRTC_HELD_ARGS),
    "about:blank",
  ];
  const child: ChildProcess = spawn(chromiumExecutablePath(), args, { stdio: ["ignore", "ignore", "pipe"] });
  let exited = false;
  child.once("exit", () => (exited = true));
  const endpoint = await new Promise<string>((found, failed) => {
    let said = "";
    const timer = setTimeout(() => failed(new Error(`Chromium did not open a DevTools port: ${said.slice(0, 400)}`)), 30_000);
    child.stderr?.on("data", (chunk) => {
      said += chunk;
      const port = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(said)?.[1];
      if (port === undefined) return;
      clearTimeout(timer);
      found(`http://127.0.0.1:${port}`);
    });
    child.once("exit", () => {
      clearTimeout(timer);
      failed(new Error(`Chromium ended before it opened a DevTools port: ${said.slice(0, 400)}`));
    });
  });
  return {
    endpoint,
    pid: child.pid!,
    alive: () => !exited,
    stop: async () => {
      if (!exited) {
        const gone = new Promise<void>((done) => child.once("exit", () => done()));
        child.kill("SIGKILL");
        await gone;
      }
      await rm(profile, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
    },
  };
}

export const TEST_REMOTE = "test-remote";
/** What the stand-in `local-process` of `mcp-test-remote-server.ts` writes to stderr when it is asked for a browser. */
export const FALLBACK_SEEN = "navvi-test: local-process was asked for a browser";

/**
 * The provider only tests have: it launches nothing. Its browser is the
 * Chromium at `endpoint`, started somewhere else, and every session is an
 * attach through the seam. Its session id is the endpoint, so `reconnect`
 * comes back to the same browser; `reconnectTo` sends it to another one, which
 * is a provider whose reconnect does not find what was left.
 */
export function testRemote(endpoint: string, reconnectTo: string = endpoint): Provider {
  const session = (at: string, request: Parameters<Provider["launch"]>[0]): ProviderSession =>
    sessionOf({ id: endpoint, provider: TEST_REMOTE, account: request.account, endpoint: at, expiry: { idleMs: null, leaseMs: null }, starting: attach(at, request) });
  return {
    name: TEST_REMOTE,
    account: "required",
    browsers: ATTACHABLE_BROWSERS,
    launch: async (request) => session(endpoint, request),
    reconnect: async (_id, request) => session(reconnectTo, request),
  };
}

/** The server in `mcp-test-remote-server.ts`, started as its own process with a real MCP client on its stdio. */
export async function connectTestRemote(spec: { endpoint: string; origins: string[]; provider?: string; browser?: string }): Promise<{ client: Client; stderr: () => string }> {
  let stderr = "";
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", resolve(REPO, "tests/mcp-test-remote-server.ts")],
    cwd: REPO,
    env: {
      ...(process.env as Record<string, string>),
      NAVVI_TEST_REMOTE_ENDPOINT: spec.endpoint,
      NAVVI_TEST_ORIGINS: JSON.stringify(spec.origins),
      NAVVI_TEST_PROVIDER: spec.provider ?? `${TEST_REMOTE}:fixture`,
      NAVVI_TEST_BROWSER: spec.browser ?? "chromium",
      // Settings that would send loopback requests around a proxy; the server must not let them reach the browser.
      NO_PROXY: "127.0.0.1,localhost",
      no_proxy: "127.0.0.1,localhost",
    },
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk) => (stderr += chunk));
  const client = new Client({ name: "navvi-test", version: "0" });
  await client.connect(transport);
  return { client, stderr: () => stderr };
}
