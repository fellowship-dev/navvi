import { randomUUID } from "node:crypto";
import type { BrowserPins } from "../browser/relaunch.js";
import { IDLE_TIMEOUT_MS, startAgentBrowser } from "./agent-browser.js";
import { startPlaywright } from "./playwright.js";
import { OWN_BROWSERS, sessionOf, type Provider } from "./provider.js";

/**
 * The built-in provider: a browser navvi starts itself, as a process on this
 * machine, and ends itself. Chromium goes through agent-browser. Camoufox
 * cannot: agent-browser refuses it, so Playwright drives it.
 *
 * It gives no DevTools endpoint, because nothing else is meant to connect to
 * this browser, and it has no `reconnect`: the browser belongs to one server.
 */
export const LOCAL_PROCESS = "local-process";

export function localProcess(pins: BrowserPins): Provider {
  return {
    name: LOCAL_PROCESS,
    account: "none",
    browsers: OWN_BROWSERS,
    async launch(request) {
      const chromium = request.browser === "chromium";
      return sessionOf({
        id: `local-${randomUUID()}`,
        provider: LOCAL_PROCESS,
        account: null,
        endpoint: null,
        // agent-browser ends a Chromium nobody has used for a while; nothing ends Camoufox but a close.
        expiry: { idleMs: chromium ? IDLE_TIMEOUT_MS : null, leaseMs: null },
        starting: chromium ? startAgentBrowser(request, pins) : startPlaywright(request, pins),
      });
    },
  };
}
