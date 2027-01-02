import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { BrowserPins } from "../browser/relaunch.js";
import type { BrowserName } from "../input/schema.js";
import { startGateway, type Gateway } from "./gateway.js";
import { isGranted, parseGrant, type Grant } from "./grant.js";
import { localProcess } from "./local-process.js";
import { Navigator } from "./navigator.js";
import { chooseProvider, ProviderError, type LaunchRequest, type Provider } from "./provider.js";
import { createMcpServer } from "./server.js";

export { GrantError, parseGrant } from "./grant.js";
export { ProviderError } from "./provider.js";

export interface McpOptions {
  allowOrigins: readonly string[];
  allowPrivateHosts: readonly string[];
  browser: BrowserName;
  /** `--provider`, as written: `name` or `name:account`. Nothing stands in for a missing one. */
  provider: string | undefined;
  /** The providers that can be named. Left out, they are the built-in ones. */
  providers?: readonly Provider[];
  headed: boolean;
  version: string;
  pins: BrowserPins;
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}

/** The providers every navvi has. There is one, and it is not a default: it has to be named like any other. */
export function builtInProviders(pins: BrowserPins): Provider[] {
  return [localProcess(pins)];
}

/** What a provider is asked with: the gateway as the browser's only route, and the browser and account that were named. */
export function launchRequest(gateway: Gateway, grant: Grant, named: { browser: BrowserName; account: string | null; headed: boolean }): LaunchRequest {
  return { gatewayUrl: gateway.url, loopbackCanaryUrl: gateway.loopbackCanaryUrl, quiet: gateway.quiet, granted: (url: string) => isGranted(grant, url), ...named };
}

/**
 * `navvi mcp`: an MCP server over stdio with one tool, `navigate`. Returns
 * when the client closes the stream or the process is told to stop, with the
 * browser session and the gateway ended. Throws `GrantError` or `ProviderError`
 * before anything starts when the grant or the provider is missing or wrong.
 */
export async function runMcp(options: McpOptions): Promise<void> {
  const grant = parseGrant(options.allowOrigins, options.allowPrivateHosts);
  const { provider, account } = chooseProvider(options.provider, options.providers ?? builtInProviders(options.pins));
  if (!provider.browsers.includes(options.browser)) {
    throw new ProviderError(`--provider ${provider.name} cannot give ${options.browser} (it gives ${provider.browsers.join(", ")}); start the server with --browser ${provider.browsers[0]} or name another provider. The browser was not changed for you`);
  }
  const gateway = await startGateway(grant);
  const request = launchRequest(gateway, grant, { browser: options.browser, account, headed: options.headed });
  // The one provider that was named. When it fails the read fails; no other provider and no other browser is tried.
  const navigator = new Navigator({ grant, start: () => provider.launch(request), watch: gateway.watch });
  const server = createMcpServer(navigator, grant, options.version);

  const closed = new Promise<void>((done) => {
    server.server.onclose = done;
    process.once("SIGINT", done);
    process.once("SIGTERM", done);
    options.stdin.once("end", done);
    options.stdin.once("close", done);
  });
  options.stderr.write(`navvi mcp: ${options.browser} from ${provider.name}${account === null ? "" : `:${account}`}, granted ${grant.origins.join(", ")}\n`);
  await server.connect(new StdioServerTransport(options.stdin as NodeJS.ReadStream, options.stdout as NodeJS.WriteStream));
  try {
    await closed;
  } finally {
    await navigator.close({ by: "navvi", reason: "the server stopped" }).catch(() => undefined);
    await server.close().catch(() => undefined);
    await gateway.close();
  }
}
