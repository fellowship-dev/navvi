import { startGateway } from "./gateway.js";
import { parseGrant } from "./grant.js";

export { GrantError } from "./grant.js";

export interface GatewayCommandOptions {
  allowOrigins: readonly string[];
  allowPrivateHosts: readonly string[];
  stdout: NodeJS.WritableStream;
}

/**
 * `navvi gateway`: the gateway without a browser, for code that reads plain
 * pages through an HTTP proxy. Prints one line of JSON, the proxy's address and
 * the granted origins, and returns when the process is told to stop, with the
 * port and every connection closed. Throws `GrantError` before a port exists
 * when the grant is missing or wrong.
 *
 * The end of stdin does not stop it: a command started in the background by a
 * script often has none.
 */
export async function runGateway(options: GatewayCommandOptions): Promise<void> {
  const grant = parseGrant(options.allowOrigins, options.allowPrivateHosts);
  const gateway = await startGateway(grant);
  // Listened for before the line is printed: whoever reads it may stop the command at once.
  const stopped = new Promise<void>((done) => {
    process.once("SIGINT", done);
    process.once("SIGTERM", done);
  });
  options.stdout.write(`${JSON.stringify({ proxy: gateway.url, granted: grant.origins })}\n`);
  await stopped;
  await gateway.close();
}
