import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { browserDownloadCommand, type BrowserPins } from "../browser/relaunch.js";
import type { BrowserName } from "../input/schema.js";
import { startGateway, type Gateway } from "./gateway.js";
import { isGranted, parseGrant, type Grant } from "./grant.js";
import { localProcess } from "./local-process.js";
import { Navigator } from "./navigator.js";
import { chooseProvider, isHosted, ProviderError, type CloseCause, type CloseReceipt, type HostedProvider, type LaunchRequest, type Provider } from "./provider.js";
import { pylot } from "./pylot.js";
import { Relay } from "./relay.js";
import { createMcpServer } from "./server.js";

export { GrantError, parseGrant } from "./grant.js";
export { ProviderError } from "./provider.js";

/** A line on stderr. A stream that cannot be written to does not keep the server from stopping what it started. */
function tell(stderr: { write(text: string): unknown }, line: string): void {
  try {
    stderr.write(`navvi mcp: ${line}\n`);
  } catch {
    // Nothing to do about a stream that is gone.
  }
}

export interface McpOptions {
  allowOrigins: readonly string[];
  allowPrivateHosts: readonly string[];
  browser: BrowserName;
  /** `--provider`, as written: `name` or `name:account`. Nothing stands in for a missing one. */
  provider: string | undefined;
  /** The providers that can be named. Left out, they are the built-in ones. */
  providers?: ReadonlyArray<Provider | HostedProvider>;
  headed: boolean;
  version: string;
  pins: BrowserPins;
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}

/** The providers every navvi has. None is a default: each has to be named, `pylot` with its route and recipe. */
export function builtInProviders(pins: BrowserPins): Array<Provider | HostedProvider> {
  return [localProcess(pins), pylot({ browserDownload: (browser) => browserDownloadCommand(browser, pins) })];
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
  if (isHosted(provider)) {
    // The machine runs navvi beside the browser and holds the grant there; nothing of it is held here, so no gateway is started.
    if (account === null) throw new ProviderError(`--provider ${provider.name} runs on an account and there is no default account; write --provider ${provider.name}:<account>`);
    provider.accepts(account);
    if (options.headed) throw new ProviderError(`--provider ${provider.name} runs the browser on another machine, which cannot show it; leave out --headed`);
    const log = (line: string): void => tell(options.stderr, line);
    // The one provider that was named. When it fails the read fails; no other provider and no browser on this machine is tried.
    const relay = new Relay({ grant, start: () => provider.launch({ browser: options.browser, account, allowOrigins: options.allowOrigins, allowPrivateHosts: options.allowPrivateHosts, log }) });
    return serve(options, relay, grant, `${options.browser} beside navvi on ${provider.name}:${account}`, (cause) => {
      // Said before the wait: stopping a box takes seconds, and a box that is still starting is waited for first.
      log("stopping; the session's box is being stopped");
      return relay.stop(cause).then((receipt) => {
        if (receipt === undefined || receipt.browser === "ended") return receipt;
        // The provider said why, in a line made of what it knows about the box, when the receipt was made: the receipt's reason,
        // which repeats what ended the session, is not written here again.
        log(`the session ${receipt.session} on ${receipt.provider} was not confirmed ended; the line of ${receipt.provider} about its box says why and how to stop it`);
        return undefined;
      });
    }, async () => undefined);
  }
  const gateway = await startGateway(grant);
  const request = launchRequest(gateway, grant, { browser: options.browser, account, headed: options.headed });
  // The one provider that was named. When it fails the read fails; no other provider and no other browser is tried.
  const navigator = new Navigator({ grant, start: () => provider.launch(request), watch: gateway.watch });
  return serve(options, navigator, grant, `${options.browser} from ${provider.name}${account === null ? "" : `:${account}`}`, (cause) => navigator.close(cause), () => gateway.close());
}

/**
 * Serves the tool over stdio until the client closes the stream or the process
 * is told to stop, then ends the session with `stop` and whatever `cleanup`
 * holds. A session that was not confirmed ended is named on stderr, with what
 * its receipt says: nobody is left to read a tool result by then.
 */
async function serve(options: McpOptions, navigator: Navigator | Relay, grant: Grant, where: string, stop: (cause: CloseCause) => Promise<CloseReceipt | undefined>, cleanup: () => Promise<void>): Promise<void> {
  const server = createMcpServer(navigator, grant, options.version);

  const closed = new Promise<void>((done) => {
    server.server.onclose = done;
    process.once("SIGINT", done);
    process.once("SIGTERM", done);
    options.stdin.once("end", done);
    options.stdin.once("close", done);
  });
  tell(options.stderr, `${where}, granted ${grant.origins.join(", ")}`);
  await server.connect(new StdioServerTransport(options.stdin as NodeJS.ReadStream, options.stdout as NodeJS.WriteStream));
  try {
    await closed;
  } finally {
    try {
      const receipt = await stop({ by: "navvi", reason: "the server stopped" });
      if (receipt !== undefined && receipt.browser !== "ended") tell(options.stderr, `the session ${receipt.session} on ${receipt.provider} was not confirmed ended: ${receipt.reason}`);
    } catch (error) {
      tell(options.stderr, `the session was not closed: ${error instanceof Error ? error.message : String(error)}`);
    }
    await server.close().catch(() => undefined);
    await cleanup();
  }
}
