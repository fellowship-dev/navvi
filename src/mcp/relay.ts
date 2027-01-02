import type { Grant } from "./grant.js";
import { admit, notALink, Queue, READ_NEEDS_URL, type NavigateRequest, type NavigateResult } from "./navigator.js";
import type { CloseCause, CloseReceipt, HostedSession } from "./provider.js";

const ABOUT_BLANK = "about:blank";

export interface RelayOptions {
  /** The same grant the navvi on the machine is started with. What it would refuse before asking its browser is refused here, before a machine is asked. */
  grant: Grant;
  /** Asks the provider for a machine. Called on the first read that is not refused, and again after `close`. */
  start: () => Promise<HostedSession>;
}

/**
 * What answers the tool when the provider hosts navvi itself. The navvi beside
 * the browser holds the grant for everything the browser does and decides the
 * outcome of every read; this passes each `read` and `follow` to it and
 * returns its answer.
 *
 * What stays here is what `Navigator` keeps for a browser on this machine: the
 * session, the page last read and the names of its links, under the same
 * rules. An address `Navigator` refuses before it asks a browser is refused
 * here before a machine is asked, so it starts none and is not sent anywhere.
 * The first read asks the provider for a machine, `close` ends it and answers
 * with the provider's receipt, and a machine that cannot be reached any more
 * ends the session with a `blocked` result that carries the receipt, so the
 * next read asks for a new one. Every machine counts its pages from one, so
 * the links are named with this server's own count: a `ref` from a machine
 * that is gone is never the name of a link on the next one. One call at a
 * time: calls are queued.
 */
export class Relay {
  private session: HostedSession | undefined;
  /** The provider being asked for a machine, until it has answered. */
  private launching: Promise<HostedSession> | undefined;
  /** Every session whose close has not answered yet, open or closing. */
  private readonly live = new Set<HostedSession>();
  private stopped = false;
  private observation = 0;
  /** This server's name for each link of the page last read: the machine's name for it, and where it goes. */
  private links = new Map<string, { ref: string; url: string }>();
  private current: string = ABOUT_BLANK;
  private readonly queue = new Queue();

  constructor(private readonly options: RelayOptions) {}

  navigate(request: NavigateRequest): Promise<NavigateResult> {
    return this.queue.run(() => this.handle(request));
  }

  /** Ends the session and answers with its receipt; undefined when none was open. The next read asks for a new one. */
  async close(cause: CloseCause): Promise<CloseReceipt | undefined> {
    const session = this.session;
    this.forget();
    return session === undefined ? undefined : this.end(session, cause);
  }

  /**
   * The server is stopping. No machine is asked for after this. A machine the
   * provider is still being asked for is waited for, and every session that
   * has not finished closing is closed and waited for, also one a `close` or a
   * failed read is ending at this moment: the answer is the receipt of the
   * last of them. Throws when the provider was being asked for a machine and
   * failed, with what it said: it may name a machine that was left running.
   * Not queued, so it does not wait for a read.
   */
  async stop(cause: CloseCause): Promise<CloseReceipt | undefined> {
    this.stopped = true;
    let failure: unknown;
    let failed = false;
    const arrived = await this.launching?.catch((error: unknown) => {
      failed = true;
      failure = error;
      return undefined;
    });
    if (arrived !== undefined) this.live.add(arrived);
    this.forget();
    let receipt: CloseReceipt | undefined;
    // A session is ended once: one that is closing already answers with that receipt.
    for (const session of [...this.live]) receipt = await this.end(session, cause);
    if (failed) throw new Error(`a machine was being asked for when the server stopped, and the provider answered: ${failure instanceof Error ? failure.message : String(failure)}`);
    return receipt;
  }

  private forget(): void {
    this.session = undefined;
    this.links.clear();
    this.current = ABOUT_BLANK;
  }

  private async end(session: HostedSession, cause: CloseCause): Promise<CloseReceipt> {
    try {
      return await session.close(cause);
    } finally {
      this.live.delete(session);
    }
  }

  private async handle(request: NavigateRequest): Promise<NavigateResult> {
    if (request.operation === "close") {
      const source = this.current;
      const receipt = await this.close({ by: "caller", reason: "the caller asked to close" });
      return { outcome: "complete", source, ...(receipt !== undefined ? { receipt } : {}) };
    }
    // What `Navigator` refuses before it asks a browser, refused here in the same words and with nothing changed.
    let address: string;
    let call: NavigateRequest;
    if (request.operation === "follow") {
      const link = request.ref === undefined ? undefined : this.links.get(request.ref);
      if (link === undefined) return { outcome: "denied", source: this.current, reason: notALink(request.ref) };
      address = link.url;
      call = { operation: "follow", ref: link.ref };
    } else {
      if (request.url === undefined) return { outcome: "denied", source: this.current, reason: READ_NEEDS_URL };
      address = request.url;
      call = { operation: "read", url: request.url };
    }
    const admitted = admit(this.options.grant, address);
    if (admitted.denied !== undefined) return admitted.denied;
    const source = admitted.source;
    if (this.stopped) return { outcome: "blocked", source, reason: "the server is stopping, and no machine was asked for" };

    let session = this.session;
    try {
      if (session === undefined) {
        this.launching = this.options.start();
        try {
          session = await this.launching;
        } finally {
          this.launching = undefined;
        }
        this.live.add(session);
        // A machine that arrived after the server's stop is ended by that stop, and is not kept.
        if (!this.stopped) this.session = session;
      }
      // Ready means the navvi beside the browser answered, not that a machine was asked for.
      const hosted = await session.ready();
      const result = await hosted.navigate(call);
      // The page was asked for: the links of the one before are no longer on screen, as in `Navigator`.
      this.links.clear();
      // A receipt here is the machine's own navvi ending its browser: it is back at the start, and so is this.
      this.current = result.receipt === undefined ? result.source : ABOUT_BLANK;
      if (result.links === undefined) return result;
      this.observation += 1;
      return {
        ...result,
        links: result.links.map((link, index) => {
          const ref = `p${this.observation}-l${index + 1}`;
          this.links.set(ref, { ref: link.ref, url: link.url });
          return { ...link, ref };
        }),
      };
    } catch (error) {
      const reason = error instanceof Error ? (error.message.split("\n")[0] ?? error.message) : String(error);
      // Nothing is known about a machine that did not answer: end the session, and let the next read ask for a new one.
      // A session is ended once: when the server's stop ended it first, this answers with that receipt.
      this.forget();
      const receipt = session === undefined ? undefined : await this.end(session, { by: "navvi", reason }).catch(() => undefined);
      return { outcome: "blocked", source, reason, ...(receipt !== undefined ? { receipt } : {}) };
    }
  }
}
