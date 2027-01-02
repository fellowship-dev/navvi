import { notALink, Queue, READ_NEEDS_URL, type NavigateRequest, type NavigateResult } from "./navigator.js";
import type { CloseCause, CloseReceipt, HostedSession } from "./provider.js";

const ABOUT_BLANK = "about:blank";

/**
 * What answers the tool when the provider hosts navvi itself. The navvi beside
 * the browser holds the grant and decides every outcome; this passes each
 * `read` and `follow` to it and returns its answer.
 *
 * What stays here is the session and the names of links. The first read asks
 * the provider for a machine, `close` ends it and answers with the provider's
 * receipt, and a machine that cannot be reached any more ends the session with
 * a `blocked` result that carries the receipt, so the next read asks for a new
 * one. Every machine counts its pages from one, so this names the links with
 * its own count, as `Navigator` does: a `ref` from a machine that is gone is
 * never the name of a link on the next one. One call at a time: calls are queued.
 */
export class Relay {
  private session: HostedSession | undefined;
  /** The provider being asked for a machine, until it has answered. */
  private launching: Promise<HostedSession> | undefined;
  private stopped = false;
  private observation = 0;
  /** This server's name for each link of the page last read, and the machine's name for it. */
  private links = new Map<string, string>();
  private current: string = ABOUT_BLANK;
  private readonly queue = new Queue();

  constructor(private readonly options: { start: () => Promise<HostedSession> }) {}

  navigate(request: NavigateRequest): Promise<NavigateResult> {
    return this.queue.run(() => this.handle(request));
  }

  /**
   * Ends the session and answers with its receipt; undefined when none was
   * open. A machine the provider is still being asked for is waited for and
   * ended too. The next read asks for a new one.
   */
  async close(cause: CloseCause): Promise<CloseReceipt | undefined> {
    const launching = this.launching;
    let session = this.session;
    this.session = undefined;
    this.links.clear();
    this.current = ABOUT_BLANK;
    if (session === undefined && launching !== undefined) session = await launching.catch(() => undefined);
    return session?.close(cause);
  }

  /** The server is stopping: ends the session as `close` does, and no machine is asked for after it. Not queued, so it does not wait for a read. */
  stop(cause: CloseCause): Promise<CloseReceipt | undefined> {
    this.stopped = true;
    return this.close(cause);
  }

  private async handle(request: NavigateRequest): Promise<NavigateResult> {
    if (request.operation === "close") {
      const source = this.current;
      const receipt = await this.close({ by: "caller", reason: "the caller asked to close" });
      return { outcome: "complete", source, ...(receipt !== undefined ? { receipt } : {}) };
    }
    // Refused here, as `Navigator` refuses them, before a machine is asked for.
    let call = request;
    if (request.operation === "follow") {
      const target = request.ref === undefined ? undefined : this.links.get(request.ref);
      if (target === undefined) return { outcome: "denied", source: this.current, reason: notALink(request.ref) };
      call = { operation: "follow", ref: target };
    } else if (request.url === undefined) {
      return { outcome: "denied", source: this.current, reason: READ_NEEDS_URL };
    }
    const source = request.url ?? this.current;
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
        // A machine that arrived after the server's stop is ended by that stop, and is not kept.
        if (!this.stopped) this.session = session;
      }
      // Ready means the navvi beside the browser answered, not that a machine was asked for.
      const hosted = await session.ready();
      const result = await hosted.navigate(call);
      this.current = result.source;
      if (result.links === undefined) return result;
      this.observation += 1;
      this.links.clear();
      return {
        ...result,
        links: result.links.map((link, index) => {
          const ref = `p${this.observation}-l${index + 1}`;
          this.links.set(ref, link.ref);
          return { ...link, ref };
        }),
      };
    } catch (error) {
      const reason = error instanceof Error ? (error.message.split("\n")[0] ?? error.message) : String(error);
      // Nothing is known about a machine that did not answer: end the session, and let the next read ask for a new one.
      // A session is ended once: when the server's stop ended it first, this answers with that receipt.
      this.session = undefined;
      this.links.clear();
      this.current = ABOUT_BLANK;
      const receipt = await session?.close({ by: "navvi", reason }).catch(() => undefined);
      return { outcome: "blocked", source, reason, ...(receipt !== undefined ? { receipt } : {}) };
    }
  }
}
