import type { NavigateRequest, NavigateResult } from "./navigator.js";
import type { CloseCause, CloseReceipt, HostedSession } from "./provider.js";

const ABOUT_BLANK = "about:blank";

/**
 * What answers the tool when the provider hosts navvi itself. The navvi beside
 * the browser holds the grant and decides every outcome; this passes each
 * `read` and `follow` to it and returns its answer unchanged.
 *
 * What stays here is the session: the first read asks the provider for a
 * machine, `close` ends it and answers with the provider's receipt, and a
 * machine that cannot be reached any more ends the session with a `blocked`
 * result that carries the receipt, so the next read asks for a new one. One
 * call at a time: calls are queued.
 */
export class Relay {
  private session: HostedSession | undefined;
  private current: string = ABOUT_BLANK;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: { start: () => Promise<HostedSession> }) {}

  navigate(request: NavigateRequest): Promise<NavigateResult> {
    const next = this.queue.then(() => this.handle(request));
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** Ends the session and answers with its receipt; undefined when none was open. The next read asks for a new one. */
  async close(cause: CloseCause): Promise<CloseReceipt | undefined> {
    const session = this.session;
    this.session = undefined;
    this.current = ABOUT_BLANK;
    return session?.close(cause);
  }

  private async handle(request: NavigateRequest): Promise<NavigateResult> {
    if (request.operation === "close") {
      const source = this.current;
      const receipt = await this.close({ by: "caller", reason: "the caller asked to close" });
      return { outcome: "complete", source, ...(receipt !== undefined ? { receipt } : {}) };
    }
    try {
      this.session ??= await this.options.start();
      // Ready means the navvi beside the browser answered, not that a machine was asked for.
      const hosted = await this.session.ready();
      const result = await hosted.navigate(request);
      this.current = result.source;
      return result;
    } catch (error) {
      const reason = error instanceof Error ? (error.message.split("\n")[0] ?? error.message) : String(error);
      // Nothing is known about a machine that did not answer: end the session, and let the next read ask for a new one.
      const receipt = await this.close({ by: "navvi", reason }).catch(() => undefined);
      return { outcome: "blocked", source: request.url ?? this.current, reason, ...(receipt !== undefined ? { receipt } : {}) };
    }
  }
}
