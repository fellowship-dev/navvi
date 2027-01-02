import { browserPins } from "../bin/cli.js";
import { GrantError, ProviderError, runMcp } from "../src/mcp/index.js";
import type { BrowserName } from "../src/input/schema.js";
import type { Provider } from "../src/mcp/provider.js";
import { FALLBACK_SEEN, testRemote } from "./mcp-helpers.js";

/**
 * `navvi mcp` with the provider only tests have. The `navvi` command cannot
 * name `test-remote`, so a test starts this file as the server process instead.
 *
 * Beside `test-remote` it offers a `local-process` that launches nothing and
 * says so on stderr when it is asked. It is there so that a fallback to a local
 * browser would have somewhere to go, and would be seen.
 */
const fallback: Provider = {
  name: "local-process",
  account: "none",
  browsers: ["camoufox", "chromium"],
  launch: async () => {
    process.stderr.write(`${FALLBACK_SEEN}\n`);
    throw new Error("the stand-in local-process launches nothing");
  },
};

// stdout belongs to the protocol.
console.log = (...parts: unknown[]) => console.error(...parts);
const env = process.env;
try {
  await runMcp({
    allowOrigins: JSON.parse(env.NAVVI_TEST_ORIGINS ?? "[]") as string[],
    allowPrivateHosts: ["127.0.0.1"],
    browser: (env.NAVVI_TEST_BROWSER ?? "chromium") as BrowserName,
    provider: env.NAVVI_TEST_PROVIDER,
    providers: [fallback, testRemote(env.NAVVI_TEST_REMOTE_ENDPOINT ?? "")],
    headed: false,
    version: "0",
    pins: browserPins(),
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
  });
} catch (error) {
  if (!(error instanceof GrantError) && !(error instanceof ProviderError)) throw error;
  process.stderr.write(`navvi: ${error.message}\n`);
  process.exitCode = 2;
}
process.stdout.write("", () => process.exit(process.exitCode ?? 0));
