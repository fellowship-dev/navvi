import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { browserPins } from "../bin/cli.js";
import { browserDownloadCommand, missingBrowserMessage } from "../src/browser/launch.js";

/**
 * A first run has no browser until the user downloads one. Outside a project
 * `npx playwright` and `npx camoufox-js` resolve the newest release, whose
 * browser build the pinned packages do not look for, so every command navvi
 * prints or documents carries the pinned version.
 */
const root = fileURLToPath(new URL("../", import.meta.url));
const pins = browserPins();

// The texts Playwright 1.60.0 and camoufox-js 0.12.0 throw when nothing is downloaded.
const NO_CHROMIUM = [
  "Failed to launch browser. Please check the following:",
  "- Try installing the required dependencies by running `npx playwright install --with-deps` (https://playwright.dev/docs/browsers).",
  "The original error is available in the `cause` property. Below is the error received when trying to launch a browser:",
  "browserType.launchPersistentContext: Executable doesn't exist at /home/me/.cache/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-linux64/chrome-headless-shell",
].join("\n");
const NO_CHROMIUM_MAC = "browserType.launch: Executable doesn't exist at /Users/me/Library/Caches/ms-playwright/chromium-1223/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
const NO_CAMOUFOX = "Version information not found at /home/me/.cache/camoufox/version.json. Please run `camoufox fetch` to install.";

describe("a missing browser names its download command", () => {
  it("pins both browsers to exact versions", () => {
    expect(pins.playwright).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pins.camoufox).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("Camoufox, the default: the fetch command, then the Chromium way out", () => {
    const message = missingBrowserMessage(new Error(NO_CAMOUFOX), pins);
    expect(message).toContain(`\`${browserDownloadCommand("camoufox", pins)}\``);
    expect(message).toContain(`\`${browserDownloadCommand("chromium", pins)}\``);
    expect(message).toContain("--browser chromium");
    expect(message!.indexOf("camoufox-js@")).toBeLessThan(message!.indexOf("playwright@"));
  });

  it("Chromium: the install command, on Linux and macOS paths", () => {
    for (const text of [NO_CHROMIUM, NO_CHROMIUM_MAC]) {
      const message = missingBrowserMessage(new Error(text), pins);
      expect(message).toContain(`\`${browserDownloadCommand("chromium", pins)}\``);
      expect(message).not.toContain("camoufox");
    }
  });

  it("reads the cause when the launcher wraps the error", () => {
    const wrapped = new Error("Failed to launch browser", { cause: new Error(NO_CHROMIUM_MAC) });
    expect(missingBrowserMessage(wrapped, pins)).toContain(browserDownloadCommand("chromium", pins));
  });

  it("leaves every other failure alone", () => {
    expect(missingBrowserMessage(new Error("net::ERR_NAME_NOT_RESOLVED at https://example.com"), pins)).toBeUndefined();
    expect(missingBrowserMessage(new Error("browserType.launch: Host system is missing dependencies to run browsers."), pins)).toBeUndefined();
    expect(missingBrowserMessage("camoufox", pins)).toBeUndefined();
  });

  it("the documents give the same commands, and none without a version", () => {
    for (const file of ["README.md", "docs/release-notes-3.1.0.md"]) {
      const text = readFileSync(`${root}${file}`, "utf8");
      expect(text, file).toContain(browserDownloadCommand("camoufox", pins));
      const install = text.slice(text.indexOf("npm install -g navvi"));
      const bare = install.slice(0, install.indexOf("\n```")).match(/npx (playwright|camoufox-js) /g);
      expect(bare, `${file}: the install block has an npx download without a version`).toBeNull();
    }
    expect(readFileSync(`${root}README.md`, "utf8")).toContain(browserDownloadCommand("chromium", pins));
  });
});
