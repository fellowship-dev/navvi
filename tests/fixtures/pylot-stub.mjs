// A stand-in for the `pylot` command, for tests/pylot.test.ts. It speaks the
// part of `pylot devbox --provider cloudflare ...` the pylot provider uses,
// and keeps its "boxes" as files under the directory NAVVI_PYLOT_STUB names.
// Nothing here reaches a network beyond loopback.
//
//   plan.json   what the test wants to happen (see `plan` below)
//   calls.jsonl every command line this stand-in was run with
//   boxes/      one record per box, the shape `status --json` prints
//   files/      what `push` copied "into the box"
//   pushed.jsonl  the contents of every file `push` carried, alone or in a
//               directory: Pylot's own push passes them through command lines
//               in the box, so they are as visible as a command line is
//   secret-<id> the secret the made-up navvi of a box derived, which no
//               request carries
//   auth-<id>.log  the `authorization` header of every request it received
//   release-<name>  a test creates this file to let go of something the plan
//               holds (`holdsUp`, `holdsInstall`, `holdsListing`,
//               `holdsDown`)
//
// A box's navvi is one of two things. By default a made-up one that answers
// the three MCP methods the provider uses and keeps a cookie like a browser
// would. With `plan.guest: "real"` it is the repository's own pylot-guest and
// `navvi mcp`, run on this machine, so a test can go through a real browser.
import { spawn } from "node:child_process";
import { createHmac, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomUUID } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const REPO = resolve(dirname(SELF), "..", "..");
const state = process.env.NAVVI_PYLOT_STUB;
if (!state) fail("NAVVI_PYLOT_STUB is not set", 2);

function fail(message, code = 1) {
  process.stderr.write(`error: ${message}\n`);
  process.exit(code);
}

const read = (file, otherwise) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : otherwise);
const plan = read(join(state, "plan.json"), {});
const boxFile = (id) => join(state, "boxes", `${id}.json`);
/** Waits until the test lets go: it creates the file `release-<name>` in the state directory. */
const held = async (name) => {
  while (!existsSync(join(state, `release-${name}`))) {
    // A test that ended without letting go removed the state directory: nothing is left to wait for.
    if (!existsSync(state)) process.exit(1);
    await new Promise((tick) => setTimeout(tick, 25));
  }
};
/** Written whole or not at all: a test reads these records while the stand-in runs. */
const save = (box) => {
  mkdirSync(join(state, "boxes"), { recursive: true });
  const part = join(state, `box-${box.id}-${process.pid}.part`);
  writeFileSync(part, JSON.stringify(box));
  renameSync(part, boxFile(box.id));
};
/** Where a path "in the box" is kept on this machine. */
const inBox = (id, path) => join(state, "files", id, path.replace(/^\/+/, ""));

function endGuest(id) {
  const pid = read(join(state, `guest-${id}.pid`), null);
  if (pid !== null) {
    try {
      // The guest leads its own process group, so the navvi and the browser under it end with it.
      process.kill(-pid, "SIGKILL");
    } catch {
      // It had ended already.
    }
  }
  rmSync(join(state, `guest-${id}.pid`), { force: true });
  rmSync(join(state, `guest-${id}.port`), { force: true });
}

/** The record of a box, after the stop a lease brings. */
function load(id) {
  if (!existsSync(boxFile(id))) fail("No Cloudflare devbox matches that ID");
  const box = read(boxFile(id));
  if (box.state === "ready" && Date.now() >= Date.parse(box.expiresAt)) {
    Object.assign(box, { state: "terminated", stoppedAt: box.expiresAt, endReason: "lease_expired" });
    save(box);
    endGuest(id);
  }
  return box;
}

const RECIPES = {
  "browser-box": { kind: "runtime", port: 8080, profile: "fixture", previewPort: 3000, browser: "chromium", leaseSeconds: 2400 },
  "plain-box": { kind: "runtime", port: 8080, profile: "fixture", previewPort: 3000, leaseSeconds: 2400 },
  "closed-box": { kind: "runtime", port: 8080, profile: "fixture", browser: "chromium", leaseSeconds: 2400 },
  // A box that holds a coding agent's credentials, and one that is given a declared credential.
  "agent-box": { kind: "runtime", port: 8080, profile: "claude", previewPort: 3000, browser: "chromium", leaseSeconds: 2400 },
  "keyed-box": { kind: "runtime", port: 8080, profile: "fixture", previewPort: 3000, browser: "chromium", leaseSeconds: 2400 },
};
/** What `recipes --secrets <name>` reports: the names of a recipe's declared credentials, never their values. */
const BINDINGS = { "keyed-box": { RECIPE_API_KEY: true } };

// ------------------------------------------------------------ the made-up navvi of a box

/** `__guest <id> <config file> <argv json>`: what `submit-exec ... node .../pylot-guest.js <config>` starts. */
async function guest(id, configFile) {
  const config = read(configFile);
  rmSync(configFile, { force: true });
  writeFileSync(join(state, `argv-${id}.json`), JSON.stringify(config.argv));
  if (plan.guest === "silent") return new Promise(() => setInterval(() => undefined, 60_000));
  const port = await freePort();
  if (plan.guest === "real") {
    // The box's own files are not there: run this repository's guest and command, with the arguments the provider wrote.
    const real = join(state, `guest-${id}.real.json`);
    writeFileSync(real, JSON.stringify({ ...config, port, argv: ["--import", "tsx", join(REPO, "bin", "cli.ts"), ...config.argv.slice(1)] }));
    const child = spawn(process.execPath, ["--import", "tsx", join(REPO, "src", "mcp", "pylot-guest.ts"), real], { stdio: ["ignore", "ignore", "pipe"], cwd: REPO });
    child.stderr.on("data", (chunk) => {
      appendFileSync(join(state, `guest-${id}.stderr`), chunk);
      if (String(chunk).includes("listening on port")) writeFileSync(join(state, `guest-${id}.port`), String(port));
    });
    return new Promise((done) => child.once("exit", done));
  }
  // The cookie jar of this box's browser; `plan.keepsCookies` makes every box share one, which no real box does.
  const jar = plan.keepsCookies ? join(state, "cookies.json") : join(state, `cookies-${id}.json`);
  const said = (method) => appendFileSync(join(state, `rpc-${id}.log`), `${method}\n`);
  // As pylot-guest does: a key pair of its own, and the secret derived from it and the provider's public half.
  const own = generateKeyPairSync("x25519");
  const shared = diffieHellman({ privateKey: own.privateKey, publicKey: createPublicKey({ key: Buffer.from(config.key, "base64url"), type: "spki", format: "der" }) });
  const secret = Buffer.from(hkdfSync("sha256", shared, Buffer.alloc(0), "navvi pylot session", 32)).toString("base64url");
  writeFileSync(join(state, `secret-${id}`), secret);
  let lastCount = 0;
  // Like a real navvi, it counts its pages from one and names their links by that count.
  let pages = 0;
  let links = new Map();
  const navigate = (call) => {
    if (call.operation === "follow") {
      const target = links.get(call.ref);
      if (target === undefined) return { outcome: "denied", source: "about:blank", reason: `"${call.ref}" is not a link of the page last read` };
      call = { operation: "read", url: target };
    }
    const url = new URL(call.url);
    if (url.pathname === "/crash") {
      // The browser in the box failed: its navvi ended that browser, forgot the page and its links, and says so with a receipt.
      links = new Map();
      return { outcome: "blocked", source: url.href, reason: "the browser failed: it crashed", receipt: { provider: "local-process", account: null, session: "local-made-up", endedBy: "navvi", reason: "the browser failed: it crashed", closedAt: new Date().toISOString(), browser: "ended" } };
    }
    if (url.pathname === "/links") {
      pages += 1;
      links = new Map([[`p${pages}-l1`, `${url.origin}/from-box-${id}`]]);
      return { outcome: "complete", source: url.href, status: 200, title: "Links", text: "One link.", links: [{ ref: `p${pages}-l1`, text: "Onward", url: `${url.origin}/from-box-${id}`, granted: true }], browser: "chromium", driver: "agent-browser" };
    }
    if (url.pathname === "/outside") return { outcome: "denied", source: url.href, reason: `${url.origin} is not a granted origin` };
    if (url.pathname === "/probe") {
      const cookies = read(jar, {});
      const sent = cookies.probe ?? "none";
      if (url.searchParams.get("set")) writeFileSync(jar, JSON.stringify({ probe: url.searchParams.get("set") }));
      return { outcome: "complete", source: url.href, status: 200, title: "navvi probe", text: `navvi probe cookie: ${sent}`, links: [], browser: "chromium", driver: "agent-browser" };
    }
    // The text is the command line this navvi was started with, so a test can see the grant and the browser it was given.
    return { outcome: "complete", source: url.href, status: 200, title: "Read in the box", text: JSON.stringify(config.argv), links: [], browser: "chromium", driver: "agent-browser" };
  };
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const send = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      if (req.method === "GET" && req.url === "/key") return send(200, { key: own.publicKey.export({ type: "spki", format: "der" }).toString("base64url") });
      appendFileSync(join(state, `auth-${id}.log`), `${req.headers.authorization ?? ""}\n`);
      // As pylot-guest does: a count that only goes up, and a digest of the count and the body under the secret.
      const text = Buffer.concat(chunks).toString("utf8");
      const proof = /^Navvi-Proof (\d+)\.(.+)$/.exec(req.headers.authorization ?? "");
      const count = Number(proof?.[1]);
      if (req.method !== "POST" || req.url !== "/rpc" || proof === null || count <= lastCount || proof[2] !== createHmac("sha256", secret).update(`${count}\n`).update(text).digest("base64url")) {
        said(`refused ${req.method} ${req.url}`);
        return send(404, { error: "not found" });
      }
      lastCount = count;
      const message = JSON.parse(text);
      said(message.method);
      if (message.id === undefined) return send(202, {});
      const result =
        message.method === "initialize"
          ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "navvi", version: "0" } }
          : message.method === "tools/list"
            ? { tools: (plan.tools ?? ["navigate"]).map((name) => ({ name })) }
            : message.method === "tools/call"
              ? ((structuredContent) => ({ content: [{ type: "text", text: JSON.stringify(structuredContent) }], structuredContent }))(navigate(message.params.arguments))
              : undefined;
      if (result === undefined) return send(200, { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
      // `holdsListing`: a navvi that is up and does not answer its tool listing until the test lets go.
      if (message.method === "tools/list" && plan.holdsListing) return void held("listing").then(() => send(200, { jsonrpc: "2.0", id: message.id, result }));
      setTimeout(() => send(200, { jsonrpc: "2.0", id: message.id, result }), plan.answersAfterMs ?? 0);
    });
  });
  await new Promise((listening) => server.listen(port, "127.0.0.1", listening));
  writeFileSync(join(state, `guest-${id}.port`), String(port));
  return new Promise(() => undefined);
}

function freePort() {
  return new Promise((found) => {
    const probe = createTcpServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => found(port));
    });
  });
}

// ------------------------------------------------------------ the commands

async function main(argv) {
  if (argv[0] === "__guest") return guest(argv[1], argv[2]);
  mkdirSync(state, { recursive: true });
  appendFileSync(join(state, "calls.jsonl"), `${JSON.stringify(argv)}\n`);
  // The provider is named on every command; this stand-in is only the cloudflare route.
  if (argv[0] !== "devbox" || argv[1] !== "--provider" || argv[2] !== "cloudflare") fail("this stand-in only takes: devbox --provider cloudflare <command>", 2);
  const [command, ...args] = argv.slice(3);

  if (command === "recipes") {
    if (plan.recipesFail) fail(plan.recipesFail);
    if (args[0] === "--secrets") {
      if (plan.secretsFail) fail(plan.secretsFail);
      const bindings = (plan.bindings ?? BINDINGS)[args[1]] ?? {};
      console.log(JSON.stringify({ recipe: args[1], bindings, ready: Object.values(bindings).every(Boolean) }));
      // `secretsExit`: the report was printed, and the command failed all the same.
      if (plan.secretsExit) return process.exit(plan.secretsExit);
      return;
    }
    return console.log(JSON.stringify(plan.recipes ?? RECIPES));
  }
  if (command === "up") {
    const id = randomUUID();
    const start = () => {
      const now = Date.now();
      save({ id, recipe: args[0], label: args[args.indexOf("--label") + 1], state: "ready", port: 8080, previewPort: 3000, createdAt: new Date(now).toISOString(), readyAt: new Date(now).toISOString(), expiresAt: new Date(now + (plan.leaseSeconds ?? 2400) * 1000).toISOString(), turns: [] });
    };
    // Like Pylot's: the id is chosen and named here, before the box is asked for. A refusal leaves no box under it.
    process.stderr.write(`Starting ${id}\n`);
    // `upSays`: what Pylot says while it waits, before it answers or fails.
    for (const line of plan.upSays ?? []) process.stderr.write(`${line}\n`);
    // `holdsUp`: Pylot has named the id and has not answered yet, until the test lets go.
    if (plan.holdsUp) await held("up");
    if (plan.upFails) {
      if (plan.upLeavesBox) start();
      fail(plan.upFails);
    }
    start();
    // `upHangsAfterStart`: the box was started, and the command that asked for it never answers.
    if (plan.upHangsAfterStart) return new Promise(() => setInterval(() => undefined, 60_000));
    return console.log(id);
  }
  if (command === "ls") {
    const dir = join(state, "boxes");
    return console.log(JSON.stringify(existsSync(dir) ? readdirSync(dir).map((file) => load(file.replace(/\.json$/, ""))) : []));
  }

  const box = load(args[0]);
  if (command === "status") {
    if (plan.statusFails) fail(plan.statusFails);
    // `settles`: a box that is stopping is recorded as stopped, with these fields, from the second time it is looked at.
    if (plan.settles && box.state === "terminating") {
      box.looks = (box.looks ?? 0) + 1;
      if (box.looks >= 2) Object.assign(box, plan.settles);
      save(box);
    }
    const { turns: _turns, ...record } = box;
    return console.log(JSON.stringify({ ...record, remainingSeconds: box.state === "ready" ? Math.max(0, Math.floor((Date.parse(box.expiresAt) - Date.now()) / 1000)) : 0 }));
  }
  if (command === "down") {
    // `holdsDown`: Pylot was asked to stop the box and has not answered yet, until the test lets go.
    if (plan.holdsDown) await held("down");
    if (plan.downFails) fail(plan.downFails);
    if (box.state !== "terminated") {
      // `downLeaves`: the state a stop leaves the box in; `downOmits`: what the record of the stop lacks.
      Object.assign(box, { state: plan.downLeaves ?? "terminated", stoppedAt: new Date().toISOString(), endReason: "operator_stop" });
      for (const field of plan.downOmits ?? []) delete box[field];
      save(box);
    }
    endGuest(box.id);
    // `downFailsAfterStop`: the box stopped, and the command that asked for it did not hear so.
    if (plan.downFailsAfterStop) fail(plan.downFailsAfterStop);
    return console.log(`${box.id} terminated`);
  }
  if (command === "turns") return console.log(JSON.stringify(box.turns));
  if (box.state !== "ready") fail(`The Cloudflare devbox ${box.id} is ${box.state}`);

  if (command === "push") {
    const [, source, dest] = args;
    if (plan.pushFails) fail(plan.pushFails);
    if (existsSync(inBox(box.id, dest))) fail(`${dest} exists in the devbox`);
    cpSync(source, inBox(box.id, dest), { recursive: true });
    const carried = (from, to) =>
      statSync(from).isFile()
        ? appendFileSync(join(state, "pushed.jsonl"), `${JSON.stringify({ dest: to, contents: readFileSync(from, "utf8") })}\n`)
        : readdirSync(from).forEach((name) => carried(join(from, name), `${to}/${name}`));
    carried(source, dest);
    return console.log(`Sent to ${dest}`);
  }
  if (command === "submit-exec") {
    const seconds = Number(args[1]);
    const remaining = Math.floor((Date.parse(box.expiresAt) - Date.now()) / 1000);
    if (!Number.isInteger(seconds) || args[2] !== "--") fail("Use submit-exec <id> <seconds> -- <argv...>");
    if (seconds > remaining) fail(`${seconds} seconds is more than the ${remaining} the lease has left`);
    const run = args.slice(3);
    const turn = { id: randomUUID(), status: "running", exec: null, run };
    if (run[0] === "sh") {
      // The install. Nothing is installed here; the plan says how it ended.
      Object.assign(turn, { status: "done", exec: { exitCode: plan.installExit ?? 0 }, output: plan.installSays ?? "added 1 package" });
    } else if (run[0] === "node" && run[1].endsWith("pylot-guest.js")) {
      const child = spawn(process.execPath, [SELF, "__guest", box.id, inBox(box.id, run[2])], { detached: true, stdio: "ignore", env: process.env });
      child.unref();
      writeFileSync(join(state, `guest-${box.id}.pid`), String(child.pid));
    } else fail("this stand-in does not run that command");
    box.turns.push(turn);
    save(box);
    return console.log(turn.id);
  }
  if (command === "wait") {
    const turn = box.turns.find((entry) => entry.id === args[1]);
    if (!turn) fail("No turn matches that ID");
    // `holdsInstall`: the install in the box has not ended yet, until the test lets go.
    if (plan.holdsInstall && turn.run[0] === "sh") await held("install");
    process.stdout.write(`${turn.output ?? ""}\n`);
    return process.exit(turn.exec?.exitCode ?? 0);
  }
  if (command === "forward") {
    if (String(box.previewPort) !== args[1]) fail(`${box.recipe} does not expose that port`);
    if (plan.forwardFails) fail(plan.forwardFails);
    // Like Pylot's: a loopback address at once, and 503 until something in the box listens.
    const server = createServer((req, res) => {
      const portFile = join(state, `guest-${box.id}.port`);
      if (!existsSync(portFile) || load(box.id).state !== "ready") return res.writeHead(503).end("Devbox service is starting");
      const upstream = httpRequest({ host: "127.0.0.1", port: Number(readFileSync(portFile, "utf8")), path: req.url, method: req.method, headers: req.headers }, (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(res);
      });
      upstream.on("error", () => res.writeHead(502).end("Devbox service is not answering"));
      req.pipe(upstream);
    });
    await new Promise((listening) => server.listen(0, "127.0.0.1", listening));
    writeFileSync(join(state, `forward-${box.id}.pid`), String(process.pid));
    console.log(`http://127.0.0.1:${server.address().port}`);
    const stop = () => process.exit(0);
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    return new Promise(() => undefined);
  }
  fail("Unsupported command or arguments. Run pylot-cloudflare devbox --help");
}

await main(process.argv.slice(2));
