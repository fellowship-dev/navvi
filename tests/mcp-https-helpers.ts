import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { BrowserName } from "../src/input/schema.js";

/** What `mcp-https.test.ts` needs besides a browser: certificates made when the test runs, a server that counts, and a machine that trusts the test's authority. */

const run = promisify(execFile);

// ------------------------------------------------------------ certificates

export interface Certificate {
  key: string;
  cert: string;
}

export interface Authority {
  /** The name in the authority's certificate, different on every run. */
  name: string;
  /** The authority's own certificate, as a file and as text. */
  file: string;
  cert: string;
  /** A server certificate for these subject names, signed by this authority. */
  issue(names: string): Promise<Certificate>;
}

/** A certificate authority that exists for one run. Its key stays in `dir`, which the test removes. */
export async function makeAuthority(dir: string, label: string): Promise<Authority> {
  const name = `Navvi test authority ${label} ${process.pid}-${Date.now()}`;
  const at = (file: string) => join(dir, `${label}-${file}`);
  await writeFile(
    at("ca.cnf"),
    ["[req]", "distinguished_name = dn", "x509_extensions = ca", "prompt = no", "[dn]", `CN = ${name}`, "[ca]", "basicConstraints = critical,CA:TRUE", "keyUsage = critical,keyCertSign,cRLSign", "subjectKeyIdentifier = hash", ""].join("\n"),
  );
  await run("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "30", "-config", at("ca.cnf"), "-keyout", at("ca.key"), "-out", at("ca.pem")]);
  let issued = 0;
  return {
    name,
    file: at("ca.pem"),
    cert: await readFile(at("ca.pem"), "utf8"),
    issue: async (names) => {
      issued += 1;
      const leaf = (file: string) => at(`leaf-${issued}.${file}`);
      await writeFile(leaf("cnf"), ["[req]", "distinguished_name = dn", "prompt = no", "[dn]", "CN = Navvi test page", ""].join("\n"));
      await writeFile(leaf("ext"), ["basicConstraints = critical,CA:FALSE", "keyUsage = critical,digitalSignature,keyEncipherment", "extendedKeyUsage = serverAuth", `subjectAltName = ${names}`, ""].join("\n"));
      await run("openssl", ["req", "-new", "-newkey", "rsa:2048", "-nodes", "-sha256", "-config", leaf("cnf"), "-keyout", leaf("key"), "-out", leaf("csr")]);
      await run("openssl", ["x509", "-req", "-sha256", "-days", "30", "-in", leaf("csr"), "-CA", at("ca.pem"), "-CAkey", at("ca.key"), "-set_serial", String(issued + 1), "-extfile", leaf("ext"), "-out", leaf("pem")]);
      return { key: await readFile(leaf("key"), "utf8"), cert: await readFile(leaf("pem"), "utf8") };
    },
  };
}

// ------------------------------------------------------------- the servers

export interface Counts {
  /** TCP connections accepted. */
  connections: number;
  /** Connections whose first byte began a TLS handshake. */
  tlsStarted: number;
  /** TLS handshakes completed. */
  handshakes: number;
  /** Requests answered over TLS and in the clear, upgrades included. */
  httpsRequests: number;
  httpRequests: number;
}

export interface CountingSite {
  /** One port answers both schemes, so `http` and `https` of the same host and port are both there to be reached. */
  https: string;
  http: string;
  counts: Counts;
  close(): Promise<void>;
}

const page = (title: string, body: string) => `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;

/** The made-up pages. `?to=<origin>` is where a page points, so one server can stand for any pair of origins. */
function answer(req: http.IncomingMessage, res: http.ServerResponse): void {
  const url = new URL(req.url ?? "/", "http://any.invalid");
  const to = url.searchParams.get("to") ?? "";
  const send = (status: number, body: string, headers: Record<string, string> = {}) =>
    void res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...headers }).end(body);
  const text = "<h1>Lock keeper</h1><p>The lock opens at nine.</p>";
  switch (url.pathname) {
    case "/":
      return send(200, page("Lock keeper", `${text}<a href="/gate">Gate</a>`));
    case "/gate":
      return send(200, page("Gate", "<h1>Gate</h1><p>The gate is shut.</p>"));
    case "/link":
      return send(200, page("Link", `${text}<a href="${to}/landed">Over there</a>`));
    case "/redirect":
      return send(302, "", { location: `${to}/landed` });
    case "/picture":
      return send(200, page("Picture", `${text}<img src="${to}/picture.png" alt="">`));
    case "/fetch":
      return send(200, page("Fetch", `${text}<script>fetch("${to}/data", { mode: "no-cors" }).catch(() => {});</script>`));
    case "/socket":
      return send(200, page("Socket", `${text}<script>try { new WebSocket("${to.replace(/^http/, "ws")}/socket"); } catch {}</script>`));
    case "/leave":
      // Sends the tab away and then adds a frame, whose document is asked for last and answers 200.
      return send(200, page("Leave", `${text}<script>location.href = "${to}/landed"; const frame = document.createElement("iframe"); frame.src = "/gate"; document.body.append(frame);</script>`));
    case "/refresh":
      return send(200, page("Refresh", text).replace("<head>", `<head><meta http-equiv="refresh" content="0; url=${to}/landed">`));
    default:
      return send(200, page("Landed", "<p>Landed.</p>"));
  }
}

/** A server on one loopback port that answers http and https and counts what reaches it, from the TCP connection up. */
export async function countingSite(certificate: Certificate): Promise<CountingSite> {
  const counts: Counts = { connections: 0, tlsStarted: 0, handshakes: 0, httpsRequests: 0, httpRequests: 0 };
  const plain = http.createServer((req, res) => {
    counts.httpRequests += 1;
    answer(req, res);
  });
  const secure = https.createServer({ key: certificate.key, cert: certificate.cert }, (req, res) => {
    counts.httpsRequests += 1;
    answer(req, res);
  });
  plain.on("upgrade", (_req, socket) => {
    counts.httpRequests += 1;
    socket.destroy();
  });
  secure.on("upgrade", (_req, socket) => {
    counts.httpsRequests += 1;
    socket.destroy();
  });
  secure.on("secureConnection", () => (counts.handshakes += 1));
  const open = new Set<net.Socket>();
  const front = net.createServer((socket) => {
    counts.connections += 1;
    open.add(socket);
    socket.on("close", () => open.delete(socket));
    socket.on("error", () => socket.destroy());
    const first = (): void => {
      const data = socket.read() as Buffer | null;
      if (data === null) return;
      socket.off("readable", first);
      socket.unshift(data);
      // 22 is the TLS record type of a handshake; no HTTP request begins with it.
      const tls = data[0] === 22;
      if (tls) counts.tlsStarted += 1;
      (tls ? secure : plain).emit("connection", socket);
    };
    socket.on("readable", first);
  });
  await new Promise<void>((ready) => front.listen(0, "127.0.0.1", ready));
  const { port } = front.address() as AddressInfo;
  return {
    https: `https://127.0.0.1:${port}`,
    http: `http://127.0.0.1:${port}`,
    counts,
    close: () =>
      new Promise<void>((done) => {
        for (const socket of open) socket.destroy();
        front.close(() => done());
      }),
  };
}

// ---------------------------------------------------- a machine that trusts

/**
 * Makes this machine trust an authority the way its owner would, and resolves with the environment to start navvi in.
 * `undoes` takes the way back of each change before the change is made, so one that fails half way is undone too.
 */
export type TrustRoute = (authority: Authority, undoes: (undo: () => Promise<unknown>) => void) => Promise<Record<string, string>>;

/** Set where the machine is the test's to change, as a CI runner is: the system keychain is written to with `sudo`, and Camoufox's own folder. */
const MAY_CHANGE_MACHINE = process.env.NAVVI_TEST_MACHINE_TRUST === "1";

function has(command: string, args: string[]): boolean {
  try {
    execFileSync(command, args, { stdio: "ignore" });
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/**
 * `security` as root, for 30 seconds at most: where macOS wants a person to confirm a change of trust it waits for
 * one without end, and a process of root's is not this test's to stop. The alarm ends it from inside.
 */
const security = (...args: string[]) => run("sudo", ["-n", "perl", "-e", "alarm 30; exec @ARGV", "security", ...args]);

/** What `security` exits with when the keychain has no such item. Any other failure says nothing about the item. */
const ITEM_NOT_FOUND = 44;

/**
 * macOS: the system keychain, where a device manager puts a company's authority. Both browsers ask it, and it is
 * changed once for both: a CI runner lets root add trust once, and from then on waits for a person.
 */
const keychain: TrustRoute = async (authority, undoes) => {
  const store = "/Library/Keychains/System.keychain";
  undoes(() =>
    security("remove-trusted-cert", "-d", authority.file).catch(() => {
      console.warn(`macOS did not let this test take back its trust setting for "${authority.name}". The certificate is out of the keychain and its key is deleted.`);
    }),
  );
  // Undone first: with the certificate gone from the keychain the setting above has nothing to apply to.
  undoes(async () => {
    try {
      await security("find-certificate", "-c", authority.name, store);
    } catch (error) {
      if ((error as { code?: unknown }).code === ITEM_NOT_FOUND) return;
      throw new Error(`could not confirm the removal of "${authority.name}" from ${store}: ${String(error)}`);
    }
    await security("delete-certificate", "-c", authority.name, store);
  });
  await security("add-trusted-cert", "-d", "-r", "trustRoot", "-k", store, authority.file);
  return {};
};

/** Linux, Chromium: the NSS database in the user's home, which is where Chromium looks. The home is the test's own, so the real one is not touched. */
const nssDatabase: TrustRoute = async (authority, undoes) => {
  const home = await mkdtemp(join(tmpdir(), "navvi-home-"));
  undoes(() => rm(home, { recursive: true, force: true, maxRetries: 3 }));
  const database = join(home, ".pki", "nssdb");
  await mkdir(database, { recursive: true });
  await run("certutil", ["-d", `sql:${database}`, "-N", "--empty-password"]);
  await run("certutil", ["-d", `sql:${database}`, "-A", "-t", "C,,", "-n", authority.name, "-i", authority.file]);
  return { HOME: home, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), ".cache", "ms-playwright") };
};

/**
 * Linux, Camoufox: the policy file in the folder Camoufox was downloaded to. Camoufox reads no certificate store of
 * a Linux machine, neither Chromium's nor the system's, and no policy in `/etc`; this is the one way to add an authority.
 */
const camoufoxPolicy: TrustRoute = async (authority, undoes) => {
  const { camoufoxPath } = await import("camoufox-js/dist/pkgman.js");
  const folder = join(String(camoufoxPath(false)), "distribution");
  if (existsSync(folder)) throw new Error(`${folder} is already there, and this test does not replace it`);
  undoes(() => rm(folder, { recursive: true, force: true }));
  await mkdir(folder);
  await writeFile(join(folder, "policies.json"), JSON.stringify({ policies: { Certificates: { Install: [authority.file] } } }));
  return {};
};

/** How this machine can be made to trust the test's authority for this browser; undefined when it cannot, and the tests that need it are skipped. */
export function trustRoute(browser: BrowserName): TrustRoute | undefined {
  // On CI every route has to be there: a missing tool then fails the run where it is used, and skips nothing.
  if (process.platform === "linux" && browser === "chromium") return MAY_CHANGE_MACHINE || has("certutil", ["-H"]) ? nssDatabase : undefined;
  if (!MAY_CHANGE_MACHINE) return undefined;
  if (process.platform === "linux") return camoufoxPolicy;
  if (process.platform === "darwin") return keychain;
  return undefined;
}
