import type { BrowserName } from "../input/schema.js";
import { DriverError, type BrowserFate, type DriverOptions, type PageDriver } from "./driver.js";
import type { NavigateRequest, NavigateResult } from "./navigator.js";

/**
 * The provider contract in types. `docs/providers.md` is the same contract in
 * words, with where each rule comes from.
 *
 * A provider launches a browser for one session. Every provider has the same
 * operations: `launch`, `ready`, `endpoint`, `reconnect`, `expiry` and `close`,
 * which answers with a receipt. A provider that hosts navvi has the same
 * operations under the same names; its `endpoint` is always null and it has no
 * `reconnect`. There is no default provider and no fallback:
 * `chooseProvider` returns the one provider that was named, or throws.
 *
 * A provider is one of two kinds. A `Provider` gives a browser, and this server
 * holds the grant with its own gateway. A `HostedProvider` gives a machine
 * that runs navvi beside the browser, and the grant is held there: this server
 * relays the tool. The session, the expiry and the close receipt are the same
 * for both.
 */

/** The browsers a navvi starts itself, as a process beside it: what `local-process` gives, here or on a machine that hosts navvi. */
export const OWN_BROWSERS: readonly BrowserName[] = ["camoufox", "chromium"];

/** Who ended a session: the tool's caller, navvi itself, or the provider (an expiry, or an end it recorded that is not known to be navvi's own). */
export type EndedBy = "caller" | "navvi" | "provider";

export interface CloseCause {
  by: EndedBy;
  /** Why, in words a person reads in the receipt. */
  reason: string;
}

/** What every close answers with. */
export interface CloseReceipt {
  provider: string;
  /** The account the session ran on; null for a provider that runs on this machine. */
  account: string | null;
  session: string;
  endedBy: EndedBy;
  reason: string;
  /** When the close had finished, as an ISO 8601 time: the provider's own record of the stop where it has one, and otherwise when navvi last looked, which `reason` then says. */
  closedAt: string;
  browser: BrowserFate;
}

/** What ends a session without anyone asking. Null where it does not apply. */
export interface Expiry {
  /** The browser is ended after this long without a command. */
  idleMs: number | null;
  /** The browser is ended this long after launch, whatever it is doing. */
  leaseMs: number | null;
}

export interface LaunchRequest extends DriverOptions {
  browser: BrowserName;
  /** The account named with the provider; null for a provider that takes none. */
  account: string | null;
}

export interface ProviderSession {
  readonly id: string;
  readonly provider: string;
  readonly account: string | null;
  /** The browser's DevTools endpoint; null when the provider drives a browser that gives none. */
  readonly endpoint: string | null;
  readonly expiry: Expiry;
  /**
   * Resolves with the driver once the browser has answered a command: it has
   * shown the page only the gateway serves. A machine that exists, or a port
   * that is open, is not ready.
   */
  ready(): Promise<PageDriver>;
  /** Ends the session. A session is ended once; a second close answers with the first receipt. */
  close(cause: CloseCause): Promise<CloseReceipt>;
}

export interface Provider {
  readonly name: string;
  /** `required`: sessions run on someone's account and it must be named. `none`: the provider runs on this machine and naming an account is an error. */
  readonly account: "required" | "none";
  /** The browsers this provider can give. */
  readonly browsers: readonly BrowserName[];
  /** Asks for a browser. The session is not ready yet; see `ProviderSession.ready`. */
  launch(request: LaunchRequest): Promise<ProviderSession>;
  /**
   * Connects again to a session that is still alive, by its id. A provider
   * that cannot do this leaves the operation out, and the probe reports
   * `unsupported`.
   */
  reconnect?(id: string, request: LaunchRequest): Promise<ProviderSession>;
}

/** What a hosted provider is asked with: the browser and the grant as they were written, for the navvi on the provider's machine to parse and hold. */
export interface HostRequest {
  browser: BrowserName;
  /** The account named with the provider. */
  account: string;
  allowOrigins: readonly string[];
  allowPrivateHosts: readonly string[];
  /** One line for the person running the server, written to stderr. */
  log: (line: string) => void;
}

/** The `navigate` tool of a navvi that runs beside the browser, on the provider's machine. */
export interface HostedNavvi {
  navigate(request: NavigateRequest): Promise<NavigateResult>;
}

/** A session on a machine that runs navvi itself. */
export interface HostedSession {
  readonly id: string;
  readonly provider: string;
  readonly account: string;
  /** Always null: nothing on this machine talks to that browser, so no DevTools endpoint is given. */
  readonly endpoint: null;
  readonly expiry: Expiry;
  /** Resolves once the navvi on the provider's machine has answered a tool listing. A machine that is up is not ready. */
  ready(): Promise<HostedNavvi>;
  /**
   * Ends the session and the machine. A session is ended once; a second close
   * answers with the first receipt. When the provider's own record says the
   * machine had ended before this close, the receipt says so, whatever `cause` was.
   */
  close(cause: CloseCause): Promise<CloseReceipt>;
}

export interface HostedProvider {
  readonly name: string;
  readonly account: "required";
  /** The browsers the navvi on the provider's machine can be started with. */
  readonly browsers: readonly BrowserName[];
  /** Throws a `ProviderError` when `account` is not written the way this provider reads it. Called before anything starts. */
  accepts(account: string): void;
  /** Asks for a machine. The session is not ready yet; see `HostedSession.ready`. */
  launch(request: HostRequest): Promise<HostedSession>;
  /** Marks the kind: what `launch` gives is a machine that runs navvi, not a browser. */
  readonly hosts: "navvi";
}

/** Whether a provider gives a machine that runs navvi, rather than a browser. */
export function isHosted(provider: Provider | HostedProvider): provider is HostedProvider {
  return "hosts" in provider;
}

/** The provider setting is missing or wrong, or a provider cannot do what was asked. The message is written for the person running the server. */
export class ProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderError";
  }
}

/**
 * The one provider `setting` names, written `name` or `name:account`. Throws a
 * `ProviderError` when nothing is named, when the name is not in `providers`,
 * or when the account does not fit. Nothing else is tried in any of those cases.
 */
export function chooseProvider<P extends Provider | HostedProvider>(setting: string | undefined, providers: readonly P[]): { provider: P; account: string | null } {
  const available = providers.map((provider) => (provider.account === "required" ? `${provider.name}:<account>` : provider.name)).join(", ");
  const text = setting?.trim() ?? "";
  if (text === "") throw new ProviderError(`navvi mcp needs --provider; there is no default provider (available: ${available})`);
  const colon = text.indexOf(":");
  const name = colon < 0 ? text : text.slice(0, colon);
  const account = colon < 0 ? null : text.slice(colon + 1);
  const provider = providers.find((candidate) => candidate.name === name);
  if (provider === undefined) throw new ProviderError(`--provider "${name}" is not a provider this navvi has (available: ${available}); no other provider was tried`);
  if (provider.account === "none" && account !== null) throw new ProviderError(`--provider ${name} runs on this machine and takes no account; write --provider ${name}`);
  if (provider.account === "required" && (account === null || account === "")) throw new ProviderError(`--provider ${name} runs on an account and there is no default account; write --provider ${name}:<account>`);
  return { provider, account };
}

/**
 * A session around a browser that has been asked for. `starting` is the
 * driver on its way; `close` ends whatever came of it and writes the receipt.
 */
export function sessionOf(spec: { id: string; provider: string; account: string | null; endpoint: string | null; expiry: Expiry; starting: Promise<PageDriver> }): ProviderSession {
  const { starting, ...facts } = spec;
  // A start that failed is reported by `ready`; nobody may be waiting for it yet.
  starting.catch(() => undefined);
  let receipt: Promise<CloseReceipt> | undefined;
  return {
    ...facts,
    ready: () => starting,
    close: (cause) =>
      (receipt ??= (async () => {
        let browser: BrowserFate;
        try {
          const driver = await starting;
          browser = await driver.close().catch((): BrowserFate => "unknown");
        } catch (error) {
          // The start failed. A browser may have been started and ended on the way, or left as it was: only the driver knows.
          browser = error instanceof DriverError ? error.browser : "unknown";
        }
        return { provider: facts.provider, account: facts.account, session: facts.id, endedBy: cause.by, reason: cause.reason, closedAt: new Date().toISOString(), browser };
      })()),
  };
}
