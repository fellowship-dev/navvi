import { spawn, type ChildProcess } from "node:child_process";
import { createHmac, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, timingSafeEqual, type KeyObject } from "node:crypto";
import { readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

/**
 * The part of the `pylot` provider that runs inside the box. `navvi mcp`
 * speaks over stdin and stdout, and Pylot carries neither into a box; it
 * carries HTTP requests to one port the recipe declares. This starts
 * `navvi mcp` as a child and puts its stdio behind that port: one JSON-RPC
 * message in the body of a `POST /rpc`, and the server's answer to it in the
 * response.
 *
 * It adds no tool and reads no page. Every message has to be proved to come
 * from the provider, so another program that can reach the port cannot use
 * the browser. The proof rests on a secret that is never sent: the provider
 * and this each make a key pair, exchange the public halves (the provider's
 * in the configuration, this one's at `GET /key`) and derive the same secret
 * from them. A message carries a count and a keyed digest of the count and the
 * body (`proofOf`); a count is accepted once, and only when it is higher than
 * the last. The secret is therefore in no file, no command line, no request
 * and no record of Pylot's. Node built-ins only: it runs before anything else
 * in the box is known to work.
 */
export interface GuestConfig {
  /** The port Pylot forwards, on every interface: Pylot reaches the box from outside its loopback. */
  port: number;
  /** The public half of the key pair the provider made for this session. Not a secret. */
  key: string;
  /** What to run after `node`: the path of navvi's command and its arguments, `mcp` first. */
  argv: string[];
}

export interface Guest {
  port: number;
  /** The public half of this side's key pair, as `GET /key` answers with it. */
  key: string;
  /** Resolves with the exit code of `navvi mcp` when it ends. */
  ended: Promise<number>;
  close(): Promise<void>;
}

const MAX_BODY = 1_048_576;

/** A key pair for one session: the private half, and the public half as text to hand to the other side. */
export function sessionKeys(): { privateKey: KeyObject; shown: string } {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  return { privateKey, shown: publicKey.export({ type: "spki", format: "der" }).toString("base64url") };
}

/** The secret both sides derive: from this side's private half and the other side's public half. */
export function sessionSecret(own: KeyObject, theirs: string): string {
  const shared = diffieHellman({ privateKey: own, publicKey: createPublicKey({ key: Buffer.from(theirs, "base64url"), type: "spki", format: "der" }) });
  return Buffer.from(hkdfSync("sha256", shared, Buffer.alloc(0), "navvi pylot session", 32)).toString("base64url");
}

const PROOF = /^Navvi-Proof (\d{1,15})\.([A-Za-z0-9_-]{43})$/;

/** The `authorization` header of one message: its count, and the digest of the count and the body under the session's secret. */
export function proofOf(secret: string, count: number, body: string): string {
  return `Navvi-Proof ${count}.${createHmac("sha256", secret).update(`${count}\n`).update(body).digest("base64url")}`;
}

function answer(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) }).end(text);
}

export async function startGuest(config: GuestConfig, stderr: NodeJS.WritableStream = process.stderr): Promise<Guest> {
  const keys = sessionKeys();
  const secret = sessionSecret(keys.privateKey, config.key);
  const child: ChildProcess = spawn(process.execPath, config.argv, { stdio: ["pipe", "pipe", "pipe"] });
  child.stderr?.pipe(stderr, { end: false });
  /** Requests the server has not answered yet, by the JSON text of their id. */
  const waiting = new Map<string, (message: unknown) => void>();
  let exit: number | undefined;
  const ended = new Promise<number>((done) => {
    child.once("error", () => done((exit = 1)));
    child.once("exit", (code) => done((exit = code ?? 1)));
  });
  void ended.then(() => {
    for (const give of waiting.values()) give(undefined);
    waiting.clear();
  });
  createInterface({ input: child.stdout! }).on("line", (line) => {
    let message: { id?: unknown };
    try {
      message = JSON.parse(line) as { id?: unknown };
    } catch {
      return;
    }
    const key = JSON.stringify(message?.id);
    const give = waiting.get(key);
    // What the server says unasked (a log line, a request of its own) has nobody to go to.
    if (give === undefined) return;
    waiting.delete(key);
    give(message);
  });

  let lastCount = 0;
  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    // The public half, for the provider to derive the secret. It gives nothing to anyone without the provider's private half.
    if (req.method === "GET" && req.url === "/key") return answer(res, 200, { key: keys.shown });
    const proof = PROOF.exec(req.headers.authorization ?? "");
    // The same answer for a wrong path and a wrong proof: nothing here says which it was.
    if (req.method !== "POST" || req.url !== "/rpc" || proof === null) {
      req.resume();
      return answer(res, 404, { error: "not found" });
    }
    const count = Number(proof[1]);
    const digest = createHmac("sha256", secret).update(`${count}\n`);
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      digest.update(chunk);
      if (size <= MAX_BODY) chunks.push(chunk);
    });
    req.on("end", () => {
      const given = Buffer.from(proof[2]!, "base64url");
      const made = digest.digest();
      // A message that was seen once proves nothing the second time: the count only goes up.
      if (given.length !== made.length || !timingSafeEqual(given, made) || count <= lastCount) return answer(res, 404, { error: "not found" });
      lastCount = count;
      if (size > MAX_BODY) return answer(res, 413, { error: "the message is larger than 1 MiB" });
      let message: { id?: unknown };
      try {
        message = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: unknown };
      } catch {
        return answer(res, 400, { error: "the body is not JSON" });
      }
      if (message === null || typeof message !== "object" || Array.isArray(message)) return answer(res, 400, { error: "the body is not one JSON-RPC message" });
      if (exit !== undefined) return answer(res, 502, { error: `navvi mcp has ended with exit code ${exit}` });
      const line = `${JSON.stringify(message)}\n`;
      if (message.id === undefined || message.id === null) {
        // A notification has no answer.
        child.stdin!.write(line);
        return answer(res, 202, {});
      }
      const key = JSON.stringify(message.id);
      if (waiting.has(key)) return answer(res, 409, { error: "a request with this id is still waiting" });
      waiting.set(key, (reply) => (reply === undefined ? answer(res, 502, { error: `navvi mcp ended with exit code ${exit} before it answered` }) : answer(res, 200, reply)));
      child.stdin!.write(line);
    });
  };

  const server: Server = createServer(handle);
  await new Promise<void>((listening, failed) => {
    server.once("error", failed);
    server.listen(config.port, "0.0.0.0", listening);
  }).catch(async (error: unknown) => {
    child.kill("SIGTERM");
    throw error;
  });
  return {
    port: (server.address() as AddressInfo).port,
    key: keys.shown,
    ended,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
      if (exit === undefined) {
        // Ending its stdin is how `navvi mcp` is told to stop: it then ends its browser and its gateway.
        child.stdin!.end();
        const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
        await ended;
        clearTimeout(timer);
      }
    },
  };
}

/** `node pylot-guest.js <config file>`: reads the configuration, removes the file and serves until `navvi mcp` ends or this is told to stop. */
async function main(path: string): Promise<number> {
  const config = JSON.parse(readFileSync(path, "utf8")) as GuestConfig;
  rmSync(path, { force: true });
  const guest = await startGuest(config);
  process.stderr.write(`navvi pylot guest: listening on port ${guest.port}\n`);
  const stop = (): void => void guest.close();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const code = await guest.ended;
  await guest.close();
  return code;
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  const path = process.argv[2];
  if (path === undefined) {
    process.stderr.write("navvi pylot guest: give the path of the configuration file\n");
    process.exit(2);
  }
  main(path).then(
    (code) => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`navvi pylot guest: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    },
  );
}
