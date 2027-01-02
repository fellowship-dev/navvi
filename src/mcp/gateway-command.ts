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
 * when the grant is missing or wrong, and whatever went wrong when the port
 * cannot be opened or nobody reads the line.
 *
 * The end of stdin does not stop it: a command started in the background by a
 * script often has none.
 */
export async function runGateway(options: GatewayCommandOptions): Promise<void> {
  const grant = parseGrant(options.allowOrigins, options.allowPrivateHosts);
  const gateway = await startGateway(grant);
  let stop: () => void = () => undefined;
  try {
    await new Promise<void>((done, failed) => {
      stop = done;
      // Listened for before the line is printed: whoever reads it may stop the command at once.
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      // Stays: a stream that failed once can say so again while the process ends.
      options.stdout.on("error", failed);
      options.stdout.write(`${JSON.stringify({ proxy: gateway.url, granted: grant.origins })}\n`);
    });
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    await gateway.close();
  }
}
