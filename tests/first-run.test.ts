import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { browserPins } from "../bin/cli.js";
import { browserDownloadCommand, missingBrowser, missingBrowserMessage } from "../src/browser/relaunch.js";

/**
 * A first run has no browser until the user downloads one. Outside a project
 * `npx playwright` and `npx camoufox-js` resolve the newest release, whose
 * browser build the pinned packages do not look for, so every command navvi
 * prints or documents for a fresh install carries the pinned version.
 */
const root = fileURLToPath(new URL("../", import.meta.url));
const pins = browserPins();
const CAMOUFOX = browserDownloadCommand("camoufox", pins);
const CHROMIUM = browserDownloadCommand("chromium", pins);

// The texts Playwright 1.60.0 and camoufox-js 0.12.0 throw when nothing is downloaded.
const NO_CHROMIUM = [
  "Failed to launch browser. Please check the following:",
  "- Try installing the required dependencies by running `npx playwright install --with-deps` (https://playwright.dev/docs/browsers).",
  "The original error is available in the `cause` property. Below is the error received when trying to launch a browser:",
  "browserType.launchPersistentContext: Executable doesn't exist at /home/me/.cache/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-linux64/chrome-headless-shell",
].join("\n");
const NO_CHROMIUM_HEADED_MAC = "browserType.launch: Executable doesn't exist at /Users/me/Library/Caches/ms-playwright/chromium-1223/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
const NO_CHROMIUM_OWN_DIR = "browserType.launch: Executable doesn't exist at /tmp/browsers/chromium_headless_shell-1223/chrome-headless-shell-mac-arm64/chrome-headless-shell";
const NO_CAMOUFOX = "Version information not found at /home/me/.cache/camoufox/version.json. Please run `camoufox fetch` to install.";
const NO_CAMOUFOX_DIR = "Camoufox executable not found at /home/me/.cache/camoufox";
const CAMOUFOX_MESSAGE = `Camoufox, the default browser, is not downloaded. Run \`${CAMOUFOX}\` and start again. To use Chromium instead, run \`${CHROMIUM}\` and add \`--browser chromium\`.`;

/** Every browser download a document tells its reader to run, as written. */
const downloads = (text: string) => [...text.matchAll(/npx (?:playwright|camoufox-js)\S* (?:install chromium|fetch)/g)].map((match) => match[0]);

describe("a missing browser names its download command", () => {
  it("pins both browsers to exact versions", () => {
    expect(pins.playwright).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pins.camoufox).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("Camoufox, the default: the fetch command, then the Chromium way out", () => {
    for (const text of [NO_CAMOUFOX, NO_CAMOUFOX_DIR]) {
      expect(missingBrowserMessage(new Error(text), pins), text).toBe(CAMOUFOX_MESSAGE);
    }
  });

  it("Chromium: headless on Linux, headed on macOS, and in a directory of its own", () => {
    for (const text of [NO_CHROMIUM, NO_CHROMIUM_HEADED_MAC, NO_CHROMIUM_OWN_DIR]) {
      expect(missingBrowserMessage(new Error(text), pins), text).toBe(`Chromium is not downloaded. Run \`${CHROMIUM}\` and start again.`);
    }
  });

  it("reads the cause when the launcher wraps the error", () => {
    expect(missingBrowser(new Error("Failed to launch browser", { cause: new Error(NO_CHROMIUM_HEADED_MAC) }))).toBe("chromium");
    expect(missingBrowser(new Error("launch options", { cause: new Error(NO_CAMOUFOX) }))).toBe("camoufox");
  });

  it("leaves every other failure alone, also one whose path names a browser", () => {
    for (const text of [
      "net::ERR_NAME_NOT_RESOLVED at https://example.com",
      "browserType.launch: Host system is missing dependencies to run browsers.",
      "ENOTDIR: not a directory, mkdir '/work/camoufox fetch.json/key_value_stores'",
      "EACCES: permission denied, open '/home/me/.cache/camoufox/version.json'",
      "ENOTDIR: not a directory, mkdir '/work/Camoufox executable not found at /key_value_stores'",
      "browserType.launch: Executable doesn't exist at /Users/chrome-test/Library/Caches/ms-playwright/firefox-1511/firefox/Nightly.app/Contents/MacOS/firefox",
      "browserType.launch: Executable doesn't exist at /opt/chromium/camoufox-bin",
    ]) {
      expect(missingBrowser(new Error(text)), text).toBeUndefined();
      expect(missingBrowserMessage(new Error(text), pins), text).toBeUndefined();
    }
    expect(missingBrowser("camoufox fetch")).toBeUndefined();
  });

  it("the README's install section gives both downloads, each with its version", () => {
    const readme = readFileSync(`${root}README.md`, "utf8");
    // Up to "From source": inside the repository `npx` resolves the pinned packages by itself.
    const install = readme.slice(readme.indexOf("\n## Install"), readme.indexOf("\nFrom source:"));
    const blocks = install.split("```bash").slice(1).map((block) => block.slice(0, block.indexOf("```")));
    expect(blocks.map(downloads)).toEqual([[CAMOUFOX], [CHROMIUM]]);
    expect(downloads(install).filter((command) => command !== CAMOUFOX && command !== CHROMIUM)).toEqual([]);
  });

  it("the release notes give the default browser's download with its version", () => {
    expect(downloads(readFileSync(`${root}docs/release-notes-3.1.0.md`, "utf8"))).toEqual([CAMOUFOX]);
  });
});

/**
 * With nothing downloaded camoufox-js used to start its own download in the
 * background. When GitHub refused the release lookup, that error ended the
 * process before navvi's line was printed.
 */
describe("a missing Camoufox is found without the network", () => {
  // camoufox-js reads CAMOUFOX_INSTALL_DIR once per process, so the cases share one directory and refill it.
  let parent: string;
  let dir: string;

  beforeAll(() => {
    parent = mkdtempSync(join(tmpdir(), "navvi-no-camoufox-"));
    dir = join(parent, "camoufox");
  });

  beforeEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.stubEnv("CAMOUFOX_INSTALL_DIR", dir);
    vi.stubEnv("NAVVI_CAMOUFOX_PATH", "");
    vi.stubEnv("APIFY_DEFAULT_BROWSER_PATH", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    rmSync(parent, { recursive: true, force: true });
  });

  /** The launch error for the install directory as it is now, with every request refused. */
  async function launchError() {
    // What GitHub answers a caller over its rate limit. camoufox-js gives up on it at once.
    const request = vi.fn(async () => new Response("rate limited", { status: 403 }));
    vi.stubGlobal("fetch", request);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const { buildCrawleeLaunchContext } = await import("../src/browser/launch.js");
      const error: unknown = await buildCrawleeLaunchContext({ browser: "camoufox", headed: false }).then(
        () => undefined,
        (reason: unknown) => reason,
      );
      // Long enough for a refused lookup to surface as an unhandled rejection.
      await new Promise((resolve) => setTimeout(resolve, 100));
      return { error, request, unhandled };
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  }

  type State = [name: string, prepare: (dir: string) => void, sentence: (dir: string) => string];
  const notFound = (dir: string) => `Camoufox executable not found at ${dir}`;
  const STATES: State[] = [
    ["no install directory", () => {}, notFound],
    ["an empty install directory", (dir) => mkdirSync(dir), notFound],
    [
      "a directory without its version file",
      (dir) => {
        mkdirSync(dir);
        writeFileSync(join(dir, "leftover.zip"), "");
      },
      (dir) => `Version information not found at ${join(dir, "version.json")}. Please run \`camoufox fetch\` to install.`,
    ],
  ];

  it.each(STATES)("%s: the download command, no request and no stray error", async (_name, prepare, sentence) => {
    prepare(dir);
    const { error, request, unhandled } = await launchError();
    // The sentence and its path show that camoufox-js looked at this directory in this state.
    expect(error instanceof Error ? error.message : error).toBe(sentence(dir));
    expect(missingBrowserMessage(error, pins)).toBe(CAMOUFOX_MESSAGE);
    expect(request).not.toHaveBeenCalled();
    expect(unhandled).toEqual([]);
  });
});
