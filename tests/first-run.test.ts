import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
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

/** Every browser download a document tells its reader to run, as written. */
const downloads = (text: string) => [...text.matchAll(/npx (?:playwright|camoufox-js)\S* (?:install chromium|fetch)/g)].map((match) => match[0]);

describe("a missing browser names its download command", () => {
  it("pins both browsers to exact versions", () => {
    expect(pins.playwright).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pins.camoufox).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("Camoufox, the default: the fetch command, then the Chromium way out", () => {
    expect(missingBrowserMessage(new Error(NO_CAMOUFOX), pins)).toBe(
      `Camoufox, the default browser, is not downloaded. Run \`${CAMOUFOX}\` and start again. To use Chromium instead, run \`${CHROMIUM}\` and add \`--browser chromium\`.`,
    );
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
