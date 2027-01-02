import { browserPins } from "../bin/cli.js";
import { browserDownloadCommand } from "../src/browser/relaunch.js";
import type { BrowserName } from "../src/input/schema.js";
import { GrantError, ProviderError, runMcp } from "../src/mcp/index.js";
import type { Provider } from "../src/mcp/provider.js";
import { pylot } from "../src/mcp/pylot.js";
import { FALLBACK_SEEN } from "./mcp-helpers.js";

/**
 * `navvi mcp` with the `pylot` provider on a stand-in `pylot` command
 * (`NAVVI_TEST_PYLOT`) and a stand-in package to copy (`NAVVI_TEST_PACKAGE`).
 * The `navvi` command finds `pylot` on PATH and copies its own built files, so
 * a test starts this file as the server process instead.
 *
 * Beside `pylot` it offers a `local-process` that launches nothing and says so
 * on stderr when it is asked, so that a fallback to a browser on this machine
 * would have somewhere to go, and would be seen.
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
const pins = browserPins();
try {
  await runMcp({
    allowOrigins: JSON.parse(env.NAVVI_TEST_ORIGINS ?? "[]") as string[],
    allowPrivateHosts: ["127.0.0.1"],
    browser: (env.NAVVI_TEST_BROWSER ?? "chromium") as BrowserName,
    provider: env.NAVVI_TEST_PROVIDER ?? "pylot:cloudflare/browser-box",
    providers: [fallback, pylot({ browserDownload: (browser) => browserDownloadCommand(browser, pins), command: env.NAVVI_TEST_PYLOT ?? "", packageRoot: env.NAVVI_TEST_PACKAGE ?? "" })],
    headed: false,
    version: "0",
    pins,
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
