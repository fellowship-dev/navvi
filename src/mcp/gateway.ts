import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { defaultResolver, type HostResolver } from "../browser/policy.js";
import { isIpLiteral, isPrivateAddress } from "../input/schema.js";
import { endpointOf, originOf, type Grant } from "./grant.js";

/**
 * The one way out for the browser a `navvi mcp` server drives. It is an HTTP
 * proxy on a loopback port, and the browser is started with it as its only
 * route, loopback included. Every request the browser makes arrives here
 * first: a page, a redirect hop, a frame, an image, a script's `fetch`, a
 * service worker, a WebSocket, the browser's own background calls. A request
 * to an origin outside the grant is answered here with an empty 403, so no
 * connection to that origin is ever opened.
 *
 * An https request, and a WebSocket, arrives as a tunnel to a host and a port,
 * which does not say which scheme is inside. The first byte the browser sends
 * does: a TLS handshake is https or wss, anything else is in the clear. The
 * tunnel passes it on only when that origin is granted, so a grant for http
 * does not open https on the same host and port, nor the reverse.
 *
 * A granted name is resolved here, once per connection, and the connection
 * goes to the address that was checked. A name that resolves to a private or
 * local address is refused unless its host is in `allowPrivateHosts`.
 *
 * What it does not cover is listed in the README: traffic that is not HTTP
 * (the drivers switch WebRTC off) and the browser's own DNS lookups.
 */
export interface GatewayWatch {
  /**
   * Ends the watch and waits for every request it received to be decided.
   * Resolves with the granted hosts the gateway refused to connect to: a name
   * that resolved to a private address, or did not resolve. A request outside
   * the grant is not in it, and neither is one that arrives after this call.
   */
  settle(): Promise<string[]>;
}

export interface Gateway {
  /** The proxy URL the browser is started with. */
  readonly url: string;
  /**
   * A second page only this gateway serves, at the gateway's own loopback
   * address. It is answered only when the request names the whole address, the
   * way a browser asks a proxy. A browser that sends loopback requests direct
   * asks this port for a path and gets a 400, so showing this page proves that
   * loopback goes through the gateway too.
   */
  readonly loopbackCanaryUrl: string;
  /**
   * Starts watching for one read. A request that arrives while the watch is
   * the current one belongs to it, however long its name takes to resolve.
   * Starting a watch ends the one before it.
   */
  watch(): GatewayWatch;
  /**
   * Resolves when the browser has asked for nothing new for `QUIET_MS`, counted
   * from this call at the earliest, and no request is waiting for its decision;
   * or after `QUIET_LIMIT_MS`. A driver waits for it between a page's load and
   * taking its text, so what a page asks for as it loads has been asked, and
   * reported by the browser, before the page is judged.
   *
   * The clock alone never ends the wait. Once the time has passed the gateway
   * reads its sockets, and what had arrived by then, also while this process
   * stood still, counts as new. Past the limit it reads all that was waiting,
   * and then the wait ends.
   */
  quiet(): Promise<void>;
  close(): Promise<void>;
}

/**
 * A page only this gateway serves. A browser that shows it is sending its
 * requests here; a browser that is not reports a name that does not resolve.
 */
export const CANARY_URL = "http://navvi-gateway.invalid/ready";
export const CANARY_TITLE = "navvi gateway ready";
const CANARY_PAGE = `<!doctype html><title>${CANARY_TITLE}</title><p>${CANARY_TITLE}</p>`;
const LOOPBACK_CANARY_PATH = "/navvi-loopback-ready";
/**
 * A page only this gateway serves, for the capability probe. With `?set=<marker>`
 * it stores the marker as a cookie; every answer shows the cookie the browser
 * sent. A marker that comes back in a later session was kept by the browser.
 */
export const PROBE_URL = "http://navvi-gateway.invalid/probe";
export const PROBE_TEXT = "navvi probe cookie: ";
const PROBE_COOKIE = "navvi-probe";

const UPSTREAM_TIMEOUT_MS = 30_000;
/** How long an open tunnel may stay without a first byte from the browser. */
export const FIRST_BYTE_TIMEOUT_MS = 30_000;
/** How long a name may take to resolve. A lookup the system never answers must not hold a read. */
export const RESOLVE_TIMEOUT_MS = 10_000;
/** How long the browser must have asked for nothing new before a page's text is taken. */
export const QUIET_MS = 500;
/** How long a page that keeps asking can hold its own read. */
export const QUIET_LIMIT_MS = 3_000;
/** How many connections the system holds for the gateway until it accepts them. */
const BACKLOG = 511;
/**
 * Past that limit, how many turns of the event loop may bring something new before the wait ends anyway: a page that
 * never stops asking must not hold its read. A turn accepts one connection and the next one reads it. Linux holds one
 * connection more than it is told and macOS up to half as many more, so this covers all that waited when the limit passed.
 */
export const QUIET_LIMIT_TURNS = 2 * BACKLOG;
/**
 * For each this many open connections, the browser's and those to sites, one more turn has to bring nothing new. A turn
 * can end after the first 1,024 events, and the next one goes on with the others. A connection can be two events, to read
 * and to write, which leaves room in each turn for more than 500 of the process's own.
 */
export const SOCKETS_PER_TURN = 250;
/** Headers that are about the hop to this proxy, not about the request. */
const HOP_HEADERS = new Set(["proxy-connection", "proxy-authorization", "proxy-authenticate"]);

/** The first byte of a TLS connection: the record type of a handshake. No HTTP request begins with it. */
const TLS_HANDSHAKE = 22;

type Verdict = { ok: true; address: string } | { ok: false; status: 403 | 502 };

/** The gateway's limits; a test shortens them. */
export interface GatewayTimes {
  resolveTimeoutMs?: number;
  firstByteMs?: number;
  quietMs?: number;
  quietLimitMs?: number;
  quietLimitTurns?: number;
  socketsPerTurn?: number;
}

export async function startGateway(grant: Grant, resolve: HostResolver = defaultResolver, times: GatewayTimes = {}): Promise<Gateway> {
  const { resolveTimeoutMs = RESOLVE_TIMEOUT_MS, firstByteMs = FIRST_BYTE_TIMEOUT_MS, quietMs = QUIET_MS, quietLimitMs = QUIET_LIMIT_MS, quietLimitTurns = QUIET_LIMIT_TURNS, socketsPerTurn = SOCKETS_PER_TURN } = times;
  const origins = new Set(grant.origins);
  const endpoints = new Set(grant.origins.map(endpointOf));
  const sockets = new Set<Duplex>();
  /** The connections plain http requests go out on, also while Node keeps them for the next request. */
  const plain = new Set<Duplex>();
  let current: { hosts: Set<string>; pending: Set<Promise<Verdict>> } | undefined;
  /** How many connections and requests have arrived, when the last one did, and how many requests are waiting for their decision. */
  let arrivals = 0;
  let lastArrival = 0;
  let deciding = 0;
  const arrived = () => {
    arrivals += 1;
    lastArrival = Date.now();
  };
  /** Known once the port is; nothing is served before that. */
  let loopbackCanaryUrl = "";

  /** The address to connect to for a granted host, checked at the moment of connecting. */
  async function decide(host: string): Promise<Verdict> {
    if (isIpLiteral(host)) return { ok: true, address: host.replace(/^\[|\]$/g, "") };
    let addresses: string[];
    let timer: NodeJS.Timeout | undefined;
    try {
      // Whichever comes first decides. An answer that comes after the time is up is not used: nothing is connected for it.
      const late = new Promise<never>((_, expired) => {
        timer = setTimeout(() => expired(new Error("the name took too long to resolve")), resolveTimeoutMs);
      });
      const lookup = resolve(host.replace(/\.$/, ""));
      lookup.catch(() => undefined);
      addresses = await Promise.race([lookup, late]);
    } catch {
      return { ok: false, status: 502 };
    } finally {
      clearTimeout(timer);
    }
    const first = addresses[0];
    if (first === undefined) return { ok: false, status: 502 };
    if (!grant.allowPrivateHosts.includes(host) && addresses.some(isPrivateAddress)) return { ok: false, status: 403 };
    return { ok: true, address: first };
  }

  /** `decide`, with the decision recorded for the watch that was current when the request arrived. */
  function addressFor(host: string): Promise<Verdict> {
    const watch = current;
    deciding += 1;
    const decision = decide(host).finally(() => {
      deciding -= 1;
    });
    if (watch === undefined) return decision;
    watch.pending.add(decision);
    return decision.then((verdict) => {
      if (!verdict.ok) watch.hosts.add(host);
      return verdict;
    });
  }

  const server = http.createServer((req, res) => {
    const refuse = (status: number) => {
      res.writeHead(status, { "content-length": "0", connection: "close" }).end();
    };
    arrived();
    void (async () => {
      let url: URL;
      try {
        url = new URL(req.url ?? "");
      } catch {
        // Not a proxy request: someone asked this port for a path.
        return refuse(400);
      }
      const page = (body: string, headers: http.OutgoingHttpHeaders = {}) => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": String(Buffer.byteLength(body)), "cache-control": "no-store", ...headers }).end(body);
      };
      if ((url.href === CANARY_URL || url.href === loopbackCanaryUrl) && req.method === "GET") return page(CANARY_PAGE);
      if (`${url.origin}${url.pathname}` === PROBE_URL && req.method === "GET") {
        const sent = new RegExp(`(?:^|; )${PROBE_COOKIE}=([a-z0-9-]{1,64})(?:;|$)`).exec(req.headers.cookie ?? "")?.[1];
        const marker = url.searchParams.get("set");
        const store = marker !== null && /^[a-z0-9-]{1,64}$/.test(marker) ? { "set-cookie": `${PROBE_COOKIE}=${marker}; Max-Age=3600; Path=/` } : {};
        return page(`<!doctype html><title>navvi probe</title><p>${PROBE_TEXT}${sent ?? "none"}</p>`, store);
      }
      const origin = originOf(url.href);
      // Only plain http arrives in this form; https arrives as CONNECT.
      if (url.protocol !== "http:" || origin === null || !origins.has(origin)) return refuse(403);
      const verdict = await addressFor(url.hostname);
      if (!verdict.ok) return refuse(verdict.status);
      const headers: http.OutgoingHttpHeaders = {};
      for (const [name, value] of Object.entries(req.headers)) {
        if (value !== undefined && !HOP_HEADERS.has(name)) headers[name] = value;
      }
      headers.host = url.host;
      const upstream = http.request({ host: verdict.address, port: url.port || 80, method: req.method, path: `${url.pathname}${url.search}`, headers, setHost: false, timeout: UPSTREAM_TIMEOUT_MS });
      upstream.on("socket", (socket) => {
        if (plain.has(socket)) return;
        plain.add(socket);
        socket.once("close", () => plain.delete(socket));
      });
      upstream.on("response", (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.statusMessage, answer.rawHeaders);
        answer.pipe(res);
      });
      upstream.on("timeout", () => upstream.destroy(new Error("upstream timeout")));
      upstream.on("error", () => {
        if (res.headersSent) res.destroy();
        else refuse(502);
      });
      req.pipe(upstream);
    })().catch(() => {
      if (!res.headersSent) refuse(502);
    });
  });

  // Node closes connections from timers of its own: one that has been idle for a few seconds, and one whose headers or
  // whole request have not come in time, for which it looks every 30 seconds. A connection opened in advance, with no
  // request yet, is among the latter. When this process stood still, those too can run before the sockets are read, and a
  // request waiting on the connection would be lost, so they are off. The gateway listens on loopback only and its client
  // is the browser: it closes the connections it no longer wants, and `close` ends the rest. One that never finishes its
  // request counts once, when it is accepted, and does not hold `quiet`.
  server.keepAliveTimeout = 0;
  server.headersTimeout = 0;
  server.requestTimeout = 0;

  server.on("connect", (req: http.IncomingMessage, client: Duplex, head: Buffer) => {
    const refuse = (status: number, text: string) => {
      client.end(`HTTP/1.1 ${status} ${text}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`);
    };
    client.on("error", () => client.destroy());
    arrived();
    void (async () => {
      let target: URL;
      try {
        target = new URL(`http://${req.url ?? ""}`);
      } catch {
        return refuse(400, "Bad Request");
      }
      const port = target.port || "80";
      if (!endpoints.has(`${target.hostname}:${port}`)) return refuse(403, "Forbidden");
      const verdict = await addressFor(target.hostname);
      if (!verdict.ok) return refuse(verdict.status, verdict.status === 403 ? "Forbidden" : "Bad Gateway");
      const upstream = net.connect({ host: verdict.address, port: Number(port), timeout: UPSTREAM_TIMEOUT_MS });
      sockets.add(upstream);
      upstream.on("close", () => sockets.delete(upstream));
      let established = false;
      upstream.once("connect", () => {
        established = true;
        upstream.setTimeout(0);
        // Nothing the browser sends is passed on before its first byte has said which origin it is for. Until then
        // no pipe joins the two sides, so whatever ends one ends the other here. The limit is counted once from now:
        // a site that keeps sending does not extend it.
        const ends = ["end", "close", "error"] as const;
        const stopWaiting = () => {
          clearTimeout(limit);
          for (const event of ends) {
            client.off(event, giveUp);
            upstream.off(event, giveUp);
          }
        };
        const giveUp = () => {
          stopWaiting();
          upstream.destroy();
          client.destroy();
        };
        const limit = setTimeout(giveUp, firstByteMs);
        for (const event of ends) {
          client.on(event, giveUp);
          upstream.on(event, giveUp);
        }
        const admit = (first: Buffer) => {
          stopWaiting();
          const origin = originOf(`${first[0] === TLS_HANDSHAKE ? "https" : "http"}://${target.hostname}:${port}`);
          if (origin === null || !origins.has(origin)) return giveUp();
          // Put back, so the pipe passes on everything, in order, as fast as the other side takes it.
          client.unshift(first);
          upstream.pipe(client);
          client.pipe(upstream);
        };
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) admit(head);
        else client.once("data", (first: Buffer) => {
          client.pause();
          admit(first);
        });
      });
      upstream.on("timeout", () => upstream.destroy(new Error("upstream timeout")));
      upstream.on("error", () => {
        if (established) client.destroy();
        else refuse(502, "Bad Gateway");
      });
      client.on("close", () => upstream.destroy());
    })().catch(() => refuse(502, "Bad Gateway"));
  });

  server.on("connection", (socket) => {
    // Its request is read a turn of the event loop later, at the earliest.
    arrived();
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise<void>((ready, failed) => {
    server.once("error", failed);
    server.listen(0, "127.0.0.1", BACKLOG, ready);
  });
  const { port } = server.address() as AddressInfo;
  loopbackCanaryUrl = `http://127.0.0.1:${port}${LOOPBACK_CANARY_PATH}`;

  return {
    url: `http://127.0.0.1:${port}`,
    loopbackCanaryUrl,
    watch: () => {
      const watch = { hosts: new Set<string>(), pending: new Set<Promise<Verdict>>() };
      current = watch;
      return {
        settle: async () => {
          if (current === watch) current = undefined;
          await Promise.allSettled([...watch.pending]);
          return [...watch.hosts];
        },
      };
    },
    quiet: async () => {
      const called = Date.now();
      let turnsPastLimit = 0;
      for (;;) {
        const now = Date.now();
        // While a request waits for its decision the browser is not done asking.
        const quietAt = (deciding > 0 ? now : Math.max(lastArrival, called)) + quietMs;
        const wait = Math.min(quietAt, called + quietLimitMs) - now;
        if (wait > 0) {
          await new Promise((done) => setTimeout(done, wait));
          continue;
        }
        // When this process stood still, the timer can run before what arrived meanwhile is read. The event loop reads
        // the sockets between a timer and the next `setImmediate`; only when that brought nothing is the browser quiet.
        const before = arrivals;
        let empty = 0;
        // The most that were open at any time: a turn may close those it read and leave the others.
        let open = 0;
        do {
          open = Math.max(open, sockets.size + plain.size);
          await new Promise((done) => setImmediate(done));
        } while (arrivals === before && ++empty <= open / socketsPerTurn);
        if (arrivals === before) return;
        if (Date.now() - called >= quietLimitMs && ++turnsPastLimit >= quietLimitTurns) return;
      }
    },
    close: () =>
      new Promise<void>((done) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => done());
      }),
  };
}
