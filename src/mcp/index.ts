import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { BrowserPins } from "../browser/relaunch.js";
import type { BrowserName } from "../input/schema.js";
import { startAgentBrowser } from "./agent-browser.js";
import type { PageDriver } from "./driver.js";
import { startGateway } from "./gateway.js";
import { isGranted, parseGrant } from "./grant.js";
import { Navigator } from "./navigator.js";
import { startPlaywright } from "./playwright.js";
import { createMcpServer } from "./server.js";

export { GrantError, parseGrant } from "./grant.js";

export interface McpOptions {
  allowOrigins: readonly string[];
  allowPrivateHosts: readonly string[];
  browser: BrowserName;
  headed: boolean;
  version: string;
  pins: BrowserPins;
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}

/**
 * `navvi mcp`: an MCP server over stdio with one tool, `navigate`. Returns
 * when the client closes the stream or the process is told to stop, with the
 * browser and the gateway ended. Throws `GrantError` before anything starts
 * when the grant is missing or malformed.
 */
export async function runMcp(options: McpOptions): Promise<void> {
  const grant = parseGrant(options.allowOrigins, options.allowPrivateHosts);
  const gateway = await startGateway(grant);
  const driverOptions = { gatewayUrl: gateway.url, quiet: gateway.quiet, granted: (url: string) => isGranted(grant, url), headed: options.headed };
  // Chromium goes through agent-browser. Camoufox cannot: agent-browser refuses it, so Playwright drives it.
  const start = (): Promise<PageDriver> => (options.browser === "chromium" ? startAgentBrowser(driverOptions, options.pins) : startPlaywright(driverOptions, options.pins));
  const navigator = new Navigator({ grant, start, watch: gateway.watch });
  const server = createMcpServer(navigator, grant, options.version);

  const closed = new Promise<void>((done) => {
    server.server.onclose = done;
    process.once("SIGINT", done);
    process.once("SIGTERM", done);
    options.stdin.once("end", done);
    options.stdin.once("close", done);
  });
  options.stderr.write(`navvi mcp: ${options.browser}, granted ${grant.origins.join(", ")}\n`);
  await server.connect(new StdioServerTransport(options.stdin as NodeJS.ReadStream, options.stdout as NodeJS.WriteStream));
  try {
    await closed;
  } finally {
    await navigator.close().catch(() => undefined);
    await server.close().catch(() => undefined);
    await gateway.close();
  }
}
