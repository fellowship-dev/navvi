import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startGateway } from "../src/mcp/gateway.js";
import { runGateway } from "../src/mcp/gateway-command.js";
import { parseGrant } from "../src/mcp/grant.js";
import { cli, REPO } from "./mcp-helpers.js";
import { countingSite, makeAuthority, type Authority, type Counts, type CountingSite } from "./mcp-https-helpers.js";

/**
 * `navvi gateway` from the outside: the command as a process of its own, and
 * `curl` through the port it prints. The servers are local and made up, and the
 * https ones use a certificate made when the test starts.
 *
 * Two names exist only here. The command is started with a name lookup that
 * sends `harbour.example` to loopback and finds no other name, so a granted name
 * that turns out to be private, and one that is not found, need no real DNS.
 *
 * A count of zero proves something only when the same server would have
 * counted, so each has its control: the same `curl`, through a second command
 * that was granted the origin.
 */

/** The header a refusal of the gateway carries. Written out here: it is what a client relies on. */
const REFUSED = "x-navvi-refused";
const NOTHING: Counts = { connections: 0, tlsStarted: 0, handshakes: 0, httpsRequests: 0, httpRequests: 0 };
const settle = (ms: number) => new Promise((done) => setTimeout(done, ms));

const RESOLVER = `import dns from "node:dns/promises";
import { syncBuiltinESMExports } from "node:module";
dns.lookup = async (name) => {
  if (name === "harbour.example") return [{ address: "127.0.0.1", family: 4 }];
  throw Object.assign(new Error("no such name: " + name), { code: "ENOTFOUND" });
};
syncBuiltinESMExports();
`;

/** Every port refused, the way a machine that has none left refuses it. */
const NO_PORT = `import net from "node:net";
net.Server.prototype.listen = function () {
  process.nextTick(() => this.emit("error", Object.assign(new Error("listen EADDRINUSE"), { code: "EADDRINUSE" })));
  return this;
};
`;

// ------------------------------------------------------------ the command

interface Command {
  child: ChildProcess;
  /** The first line of standard output. */
  line: string;
  proxy: string;
  stdout(): string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

let dir: string;
const started: ChildProcess[] = [];

/** `navvi gateway` as a process, with a script of this test's own loaded before it. */
function launch(flags: string[], preload: string): ChildProcess {
  const child = spawn(process.execPath, ["--import", "tsx", "--import", pathToFileURL(join(dir, preload)).href, resolve(REPO, "bin/cli.ts"), "gateway", ...flags], {
    cwd: REPO,
    // No browser to find: the home, the browsers' folder and the PATH are empty. Nothing to read on stdin either.
    env: { ...process.env, HOME: join(dir, "home"), PLAYWRIGHT_BROWSERS_PATH: join(dir, "browsers"), PATH: join(dir, "bin") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  started.push(child);
  return child;
}

/** Starts `navvi gateway` and resolves with its first line; rejects with what it wrote to stderr when it ends before that. */
async function start(origins: string[], privateHosts: string[]): Promise<Command> {
  const child = launch([...origins.flatMap((origin) => ["--allow-origin", origin]), ...privateHosts.flatMap((host) => ["--allow-private-host", host])], "resolver.mjs");
  let out = "";
  let err = "";
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => child.once("close", (code, signal) => done({ code, signal })));
  child.stderr!.on("data", (chunk) => (err += chunk));
  const line = await new Promise<string>((ready, failed) => {
    child.stdout!.on("data", (chunk) => {
      out += chunk;
      if (out.includes("\n")) ready(out.slice(0, out.indexOf("\n")));
    });
    void exited.then(({ code }) => failed(new Error(`navvi gateway ended with ${code} before it printed a line: ${err}`)));
  });
  return { child, line, proxy: (JSON.parse(line) as { proxy: string }).proxy, stdout: () => out, exited };
}

/** What runs as a child of a process, by its command line. */
function childrenOf(pid: number): string[] {
  return execFileSync("ps", ["-A", "-ww", "-o", "ppid=,args="], { encoding: "utf8" })
    .split("\n")
    .map((row) => /^\s*(\d+)\s+(.*)$/.exec(row))
    .filter((row) => row !== null && Number(row[1]) === pid)
    .map((row) => row![2]!);
}

// ------------------------------------------------------------------- curl

interface Fetched {
  /** curl's exit code: 0, or 56 when the tunnel was refused. */
  exit: number;
  /** Every answer in the order it came. Over https the first is the proxy's, to the request for a tunnel. */
  answers: Array<{ status: number; refused: string | null; headers: string }>;
  body: string;
}

let fetches = 0;

async function curl(proxy: string, url: string, ...more: string[]): Promise<Fetched> {
  fetches += 1;
  const at = (file: string) => join(dir, `fetch-${fetches}.${file}`);
  const [headers, body] = [at("headers"), at("body")];
  await Promise.all([writeFile(headers, ""), writeFile(body, "")]);
  const exit = await new Promise<number>((done, failed) => {
    // -q: no settings of this machine's own. Five seconds: no test makes more than eight of these, and a test has sixty.
    execFile("curl", ["-q", "-sS", "--max-time", "5", "--noproxy", "", "--proxy", proxy, "--cacert", authority.file, "-D", headers, "-o", body, ...more, url], (error) => {
      if (error !== null && typeof error.code !== "number") failed(error);
      else done(Number(error?.code ?? 0));
    });
  });
  const answers = (await readFile(headers, "utf8"))
    .split("\r\n\r\n")
    .filter((block) => block.trim() !== "")
    .map((block) => {
      const values = [...block.matchAll(/^([^:\r\n]+): *(.*?)\r?$/gm)].filter(([, name]) => name!.toLowerCase() === REFUSED).map(([, , value]) => value!);
      return { status: Number(block.split(" ")[1]), refused: values.length === 0 ? null : values.join(", "), headers: block.toLowerCase() };
    });
  return { exit, answers, body: await readFile(body, "utf8") };
}

/** Status and refusal of every answer, which is what a client decides by. */
const verdicts = (fetched: Fetched) => fetched.answers.map(({ status, refused }) => [status, refused]);

// ------------------------------------------------------------ the servers

let authority: Authority;
/** The granted site, over http and https. */
let plain: http.Server;
let secure: https.Server;
let site: { http: string; https: string };
/** Called when a request for `/slow` has arrived. */
let slowArrived: () => void = () => undefined;
/** An origin that was not granted. */
let outsider: CountingSite;
/** Where `harbour.example` leads: a granted name with a private address. */
let harbour: CountingSite;
let harbourNamed: { http: string; https: string };

function pages(req: http.IncomingMessage, res: http.ServerResponse): void {
  switch (req.url) {
    case "/":
      return void res.writeHead(200, { "content-type": "text/plain" }).end("The lock opens at nine.");
    case "/shut":
      return void res.writeHead(403, { "content-length": "0" }).end();
    case "/forged":
      // The site's own 403, dressed as the gateway's, twice and in two spellings.
      return void res.writeHead(403, ["X-Navvi-Refused", "outside-grant", "x-navvi-refused", "private-address", "x-lock", "shut", "content-length", "0"]).end();
    case "/away":
      return void res.writeHead(302, { location: `${outsider.http}/landed`, "content-length": "0" }).end();
    case "/slow":
      return slowArrived();
    default:
      return void res.writeHead(404, { "content-length": "0" }).end();
  }
}

async function openPort(server: net.Server): Promise<number> {
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return (server.address() as AddressInfo).port;
}

/** The command under test, and the control: the same with the two other servers granted too. */
let gateway: Promise<Command>;
let granted: string[];
let control: Promise<Command>;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "navvi-gateway-"));
  await Promise.all(["home", "browsers", "bin"].map((folder) => mkdir(join(dir, folder))));
  await writeFile(join(dir, "resolver.mjs"), RESOLVER);
  await writeFile(join(dir, "no-port.mjs"), NO_PORT);
  authority = await makeAuthority(dir, "gateway");
  const certificate = await authority.issue("IP:127.0.0.1,DNS:harbour.example");
  plain = http.createServer(pages);
  secure = https.createServer({ key: certificate.key, cert: certificate.cert }, pages);
  site = { http: `http://127.0.0.1:${await openPort(plain)}`, https: `https://127.0.0.1:${await openPort(secure)}` };
  outsider = await countingSite(certificate);
  harbour = await countingSite(certificate);
  const { port } = new URL(harbour.http);
  harbourNamed = { http: `http://harbour.example:${port}`, https: `https://harbour.example:${port}` };
  granted = [site.http, site.https, harbourNamed.http, harbourNamed.https, "http://nowhere.example", "https://nowhere.example"];
  gateway = start(granted, ["127.0.0.1"]);
  control = start([...granted, outsider.http, outsider.https], ["127.0.0.1", "harbour.example"]);
  // Each test awaits the one it needs, so a command that does not start fails every test by name.
  await Promise.allSettled([gateway, control]);
}, 120_000);

afterAll(async () => {
  for (const child of started) child.kill("SIGKILL");
  for (const server of [plain, secure]) {
    server?.closeAllConnections();
    server?.close();
  }
  await Promise.all([outsider?.close(), harbour?.close()]);
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

describe("navvi gateway", () => {
  it("prints one line of JSON with the proxy's address and the granted origins, and goes on running", async () => {
    const command = await gateway;
    expect(JSON.parse(command.line)).toEqual({ proxy: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/), granted });
    expect(verdicts(await curl(command.proxy, `${site.http}/`))).toEqual([[200, null]]);
    expect(command.stdout()).toBe(`${command.line}\n`);
    expect(command.child.exitCode).toBeNull();
  });

  it("gives curl a granted page over http and over https", async () => {
    const { proxy } = await gateway;
    const clear = await curl(proxy, `${site.http}/`);
    expect({ exit: clear.exit, seen: verdicts(clear), body: clear.body }).toEqual({ exit: 0, seen: [[200, null]], body: "The lock opens at nine." });
    const tls = await curl(proxy, `${site.https}/`);
    expect({ exit: tls.exit, seen: verdicts(tls), body: tls.body }).toEqual({ exit: 0, seen: [[200, null], [200, null]], body: "The lock opens at nine." });
  });

  it("sends nothing to an origin that was not granted: by address, through a tunnel or by a redirect", async () => {
    const everyWay = async (proxy: string) => [
      await curl(proxy, `${outsider.http}/`),
      await curl(proxy, `${outsider.https}/`),
      await curl(proxy, `${outsider.http}/`, "--proxytunnel"),
      await curl(proxy, `${site.http}/away`, "--location"),
    ];
    const refused = await everyWay((await gateway).proxy);
    await settle(200);
    expect(refused.map(verdicts)).toEqual([[[403, "outside-grant"]], [[403, "outside-grant"]], [[403, "outside-grant"]], [[302, null], [403, "outside-grant"]]]);
    expect(refused.map(({ body }) => body)).toEqual(["", "", "", ""]);
    expect(outsider.counts).toEqual(NOTHING);

    // The control: the same four, through a command that was granted the origin.
    const reached = await everyWay((await control).proxy);
    expect(reached.map(({ exit, answers }) => [exit, answers.at(-1)?.status])).toEqual([[0, 200], [0, 200], [0, 200], [0, 200]]);
    expect(outsider.counts).toMatchObject({ tlsStarted: 1, handshakes: 1, httpsRequests: 1, httpRequests: 3 });
    expect(outsider.counts.connections).toBeGreaterThan(0);
  });

  it("says so when a granted name has a private address, and sends nothing there", async () => {
    const { proxy } = await gateway;
    expect(verdicts(await curl(proxy, `${harbourNamed.http}/`))).toEqual([[403, "private-address"]]);
    expect(verdicts(await curl(proxy, `${harbourNamed.https}/`))).toEqual([[403, "private-address"]]);
    await settle(200);
    expect(harbour.counts).toEqual(NOTHING);

    // The control: the same name leads to this server once it is named as a private host.
    const through = (await control).proxy;
    expect(verdicts(await curl(through, `${harbourNamed.http}/`))).toEqual([[200, null]]);
    expect(verdicts(await curl(through, `${harbourNamed.https}/`))).toEqual([[200, null], [200, null]]);
    expect(harbour.counts).toMatchObject({ httpRequests: 1, httpsRequests: 1 });
  });

  it("says so when a granted name is not found", async () => {
    const { proxy } = await gateway;
    expect(verdicts(await curl(proxy, "http://nowhere.example/"))).toEqual([[502, "name-not-resolved"]]);
    expect(verdicts(await curl(proxy, "https://nowhere.example/"))).toEqual([[502, "name-not-resolved"]]);
  });

  it("does not let a site pass for the gateway", async () => {
    const { proxy } = await gateway;
    // The site's own refusal carries no such header.
    expect(verdicts(await curl(proxy, `${site.http}/shut`))).toEqual([[403, null]]);
    // Nor does one the site dressed up. Its other headers are passed on.
    const forged = await curl(proxy, `${site.http}/forged`);
    expect(verdicts(forged)).toEqual([[403, null]]);
    expect(forged.answers[0]!.headers).toContain("x-lock: shut");
    // Over https the proxy cannot read what the site sends, and answers first: the tunnel was opened, so the 403 after it is the site's.
    const tls = await curl(proxy, `${site.https}/forged`);
    expect(verdicts(tls)).toEqual([[200, null], [403, "outside-grant, private-address"]]);
    expect(tls.exit).toBe(0);
    expect((await curl(proxy, `${outsider.https}/`)).exit).not.toBe(0);
  });

  it("starts no browser, and needs none", async () => {
    const { child, proxy } = await gateway;
    expect(verdicts(await curl(proxy, `${site.http}/`))).toEqual([[200, null]]);
    // esbuild is how this test runs TypeScript; the published command is JavaScript and has no such child.
    expect(childrenOf(child.pid!).filter((command) => !command.includes("esbuild"))).toEqual([]);
    expect(await readdir(join(dir, "browsers"))).toEqual([]);
    // The control: the list does show a child, the command itself.
    expect(childrenOf(process.pid).some((command) => command.includes("bin/cli.ts gateway"))).toBe(true);
  });

  it.each(["SIGTERM", "SIGINT"] as const)("closes its port and its connections on %s, and ends with 0", async (signal) => {
    const command = await start([site.http, site.https], ["127.0.0.1"]);
    const port = Number(new URL(command.proxy).port);
    const arrived = new Promise<void>((done) => (slowArrived = done));
    /** A connection to the proxy that is left open: its first answer, if one comes, and its end. */
    const connection = (request: string) => {
      const socket = net.connect(port, "127.0.0.1", () => socket.write(request));
      const answered = new Promise<string>((done) => socket.once("data", (data) => done(data.toString())));
      const closed = new Promise<void>((done) => socket.once("close", () => done()));
      // A reset is an end like any other.
      socket.on("error", () => undefined);
      return { socket, answered, closed };
    };
    const tunnel = connection(connect(site.https));
    const waiting = connection(get(`${site.http}/slow`));
    expect(await tunnel.answered).toContain("200 Connection Established");
    await arrived;
    expect([tunnel.socket.destroyed, waiting.socket.destroyed, command.child.exitCode]).toEqual([false, false, null]);

    command.child.kill(signal);
    await Promise.all([tunnel.closed, waiting.closed]);
    expect(await command.exited).toEqual({ code: 0, signal: null });
    expect(command.stdout()).toBe(`${command.line}\n`);
    const again = await new Promise<string | undefined>((done) => {
      const socket = net.connect(port, "127.0.0.1", () => (socket.destroy(), done("connected")));
      socket.on("error", (error: NodeJS.ErrnoException) => done(error.code));
    });
    expect(again).toBe("ECONNREFUSED");
  });
});

/** One request written by hand on a connection of its own. */
function send(proxy: string, request: string): { socket: net.Socket; closed: Promise<void> } {
  const { hostname, port } = new URL(proxy);
  const socket = net.connect(Number(port), hostname, () => socket.write(request));
  socket.on("error", () => undefined);
  socket.resume();
  return { socket, closed: new Promise((done) => socket.once("close", () => done())) };
}

const get = (url: string) => `GET ${url} HTTP/1.1\r\nHost: ${new URL(url).host}\r\n\r\n`;
const connect = (origin: string) => `CONNECT ${new URL(origin).host} HTTP/1.1\r\nHost: ${new URL(origin).host}\r\n\r\n`;

/** Waits until something holds, for two seconds at most, and says whether it does. */
async function within2s(holds: () => boolean): Promise<boolean> {
  for (const end = Date.now() + 2_000; !holds() && Date.now() < end; ) await settle(20);
  return holds();
}

describe("closing the gateway, seen from the site", () => {
  it("ends every connection to the site: one kept open after an answer, one waiting for an answer, one tunnel", async () => {
    const open = new Set<net.Socket>();
    let asked = 0;
    const far = http.createServer((req, res) => {
      asked += 1;
      if (req.url !== "/slow") res.end("here");
    });
    far.on("connection", (socket) => {
      open.add(socket);
      socket.on("close", () => open.delete(socket));
    });
    const origin = `http://127.0.0.1:${await openPort(far)}`;
    const direct = await startGateway(parseGrant([origin], ["127.0.0.1"]));
    try {
      send(direct.url, get(`${origin}/slow`));
      expect(await within2s(() => asked === 1)).toBe(true);
      // A second request while the first still waits, so it has a connection of its own, which is kept after the answer.
      expect((await curl(direct.url, `${origin}/`)).body).toBe("here");
      send(direct.url, connect(origin));
      expect(await within2s(() => open.size === 3)).toBe(true);
      await direct.close();
      // Before the site itself gives up on an idle connection, which takes it five seconds.
      expect(await within2s(() => open.size === 0)).toBe(true);
    } finally {
      await direct.close().catch(() => undefined);
      far.closeAllConnections();
      far.close();
    }
  });

  it("opens nothing for a name that is found only after the close", async () => {
    const late = await countingSite(await authority.issue("DNS:harbour.example"));
    const origin = `http://harbour.example:${new URL(late.http).port}`;
    /** Asks in both ways, waits for both lookups, and closes either before or after the name is found. */
    const ask = async (order: "close first" | "answer first") => {
      const answers: Array<(addresses: string[]) => void> = [];
      const direct = await startGateway(parseGrant([origin], ["harbour.example"]), () => new Promise((found) => answers.push(found)));
      try {
        send(direct.url, get(`${origin}/`));
        send(direct.url, connect(origin));
        expect(await within2s(() => answers.length === 2)).toBe(true);
        if (order === "close first") await direct.close();
        for (const found of answers) found(["127.0.0.1"]);
        await settle(300);
      } finally {
        await direct.close().catch(() => undefined);
      }
    };
    try {
      await ask("close first");
      expect(late.counts).toEqual(NOTHING);
      // The control: the same two requests, with the name found in time.
      await ask("answer first");
      expect(late.counts).toMatchObject({ connections: 2, httpRequests: 1 });
    } finally {
      await late.close();
    }
  });
});

describe("navvi gateway, when it cannot go on", () => {
  const flags = ["--allow-origin", "https://example.com"];
  /** What a command wrote to stderr, and how it ended. */
  const ending = (child: ChildProcess) => {
    let stderr = "";
    child.stderr!.on("data", (chunk) => (stderr += chunk));
    return new Promise<{ code: number | null; stderr: string }>((done) => child.once("close", (code) => done({ code, stderr })));
  };

  it("ends with 1 and one line when nobody reads its output", async () => {
    const child = launch(flags, "resolver.mjs");
    const ended = ending(child);
    child.stdout!.destroy();
    expect(await ended).toEqual({ code: 1, stderr: expect.stringMatching(/^navvi: navvi gateway stopped: [^\n]*EPIPE[^\n]*\n$/) });
  });

  it("leaves no signal listener behind, and no port open", async () => {
    const listeners = () => [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
    const before = listeners();
    let line = "";
    const broken = new Writable({
      write(chunk, _encoding, done) {
        line += String(chunk);
        done(new Error("nobody reads this"));
      },
    });
    await expect(runGateway({ allowOrigins: ["https://example.com"], allowPrivateHosts: [], stdout: broken })).rejects.toThrow("nobody reads this");
    expect(listeners()).toEqual(before);
    const { socket, closed } = send((JSON.parse(line) as { proxy: string }).proxy, "");
    await closed;
    expect(socket.bytesRead).toBe(0);
    expect(socket.errored).toMatchObject({ code: "ECONNREFUSED" });
  }, 10_000);

  it("ends with 1 and one line when no port can be opened", async () => {
    const child = launch(flags, "no-port.mjs");
    let stdout = "";
    child.stdout!.on("data", (chunk) => (stdout += chunk));
    expect(await ending(child)).toEqual({ code: 1, stderr: "navvi: navvi gateway stopped: listen EADDRINUSE\n" });
    expect(stdout).toBe("");
  });
});

describe("navvi gateway, before anything starts", () => {
  it.each([
    ["no origin at all", []],
    ["a pattern", ["--allow-origin", "https://*.example.com"]],
    ["a path", ["--allow-origin", "https://example.com/docs"]],
    ["no scheme", ["--allow-origin", "example.com"]],
    ["credentials", ["--allow-origin", "https://user:secret@example.com"]],
    ["a local origin nobody named", ["--allow-origin", "https://example.com,http://127.0.0.1:9"]],
    ["a flag without its value", ["--allow-origin"]],
  ])("refuses %s in the words of navvi mcp, with exit 2 and nothing on stdout", async (_what, flags) => {
    const mcp = await cli(["mcp", ...flags]);
    expect(mcp.code).toBe(2);
    expect(mcp.stderr).not.toBe("");
    expect(await cli(["gateway", ...flags])).toEqual({ code: 2, stdout: "", stderr: mcp.stderr });
  });

  it.each([
    ["a flag that is about a browser", ["--allow-origin", "https://example.com", "--browser", "chromium"], "navvi gateway does not take --browser"],
    ["a bare name", ["example.com"], "origins are given with --allow-origin"],
  ])("refuses %s", async (_what, flags, message) => {
    const result = await cli(["gateway", ...flags]);
    expect(result).toMatchObject({ code: 2, stdout: "" });
    expect(result.stderr).toContain(message);
  });

  it("prints the usage for --help and starts nothing", async () => {
    const result = await cli(["gateway", "--help"]);
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(result.stdout).toContain("navvi gateway --allow-origin <origin>");
  });
});
