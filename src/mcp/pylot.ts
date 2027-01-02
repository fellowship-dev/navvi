import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserName } from "../input/schema.js";
import type { BrowserFate } from "./driver.js";
import type { NavigateRequest, NavigateResult } from "./navigator.js";
import type { GuestConfig } from "./pylot-guest.js";
import { ProviderError, type CloseCause, type CloseReceipt, type Expiry, type HostRequest, type HostedNavvi, type HostedProvider, type HostedSession } from "./provider.js";

/**
 * The `pylot` provider: a box of Pylot, our devbox tool, that runs the whole
 * of `navvi mcp` beside its browser. The gateway, the browser and the grant
 * are then on one loopback, as they are under `local-process`, and this server
 * relays the tool to it.
 *
 * It drives the `pylot devbox` command that is installed on this machine and
 * nothing else of Pylot's. The account is written `<route>/<recipe>`: the
 * route is what `pylot devbox --provider` takes, the recipe is the box. Neither
 * has a default. Which Pylot Worker and which operator that is, is the
 * installed command's own configuration; navvi never reads it, and no
 * credential of this machine is sent to the box.
 *
 * The way in is `pylot devbox forward`, which carries HTTP to the one port a
 * recipe declares and is refused without the operator's token. `pylot-guest`
 * puts the stdio of `navvi mcp` behind that port.
 */
export const PYLOT = "pylot";

/** The routes whose command set this file speaks. Pylot's other route has other commands and is not driven. */
const ROUTES = ["cloudflare"] as const;

export interface PylotWaits {
  /** `up`, which itself waits for a free slot. */
  upMs: number;
  pushMs: number;
  /** The most the install in the box may take, in seconds; Pylot ends the command after it. */
  provisionSeconds: number;
  /** For `forward` to print its address. */
  forwardMs: number;
  /** For the navvi in the box to answer a tool listing, once it was started. */
  readyMs: number;
  /** For one `navigate` call to be answered. */
  callMs: number;
  /** `down` and `status`. */
  controlMs: number;
  /** For a box whose lease is over to be recorded as stopped. */
  settleMs: number;
}

const WAITS: PylotWaits = { upMs: 300_000, pushMs: 300_000, provisionSeconds: 900, forwardMs: 30_000, readyMs: 120_000, callMs: 180_000, controlMs: 60_000, settleMs: 15_000 };

export interface PylotOptions {
  /** The command that downloads a browser in the box, at the versions this release pins. */
  browserDownload: (browser: BrowserName) => string;
  /** The Pylot command. Left out, it is `pylot`, found on PATH. */
  command?: string;
  /** The directory of this package, whose files go into the box. Left out, it is found from this file. */
  packageRoot?: string;
  waits?: Partial<PylotWaits>;
  /** The time, for the lease. Left out, it is the clock. */
  now?: () => number;
}

/** What `pylot devbox status <id> --json` answers with, as far as it is read here. */
interface BoxRecord {
  id?: string;
  state?: string;
  createdAt?: string;
  expiresAt?: string;
  stoppedAt?: string;
  endReason?: string;
}

interface Said {
  code: number;
  stdout: string;
  stderr: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The first thing a failed command said, without its `error:` and cut short: a line for a message, not a log. */
function firstLine(said: Said): string {
  const line = `${said.stderr}\n${said.stdout}`.split("\n").map((part) => part.trim()).find((part) => part !== "" && !part.startsWith("Turn ")) ?? `exit code ${said.code}`;
  return line.replace(/^error:\s*/i, "").slice(0, 300);
}

const message = (error: unknown): string => (error instanceof Error ? (error.message.split("\n")[0] ?? error.message) : String(error));

/** The route and the recipe in `account`. Throws when it is not written `<route>/<recipe>` or names a route this file does not drive. */
function parseAccount(account: string): { route: string; recipe: string } {
  const match = /^([A-Za-z0-9-]+)\/([A-Za-z0-9][A-Za-z0-9._-]*)$/.exec(account);
  if (match === null) {
    throw new ProviderError(`--provider ${PYLOT} needs the route and the recipe of the box, written ${PYLOT}:<route>/<recipe>; neither has a default ("${account}" is not that)`);
  }
  const [, route, recipe] = match as unknown as [string, string, string];
  if (!(ROUTES as readonly string[]).includes(route)) {
    throw new ProviderError(`--provider ${PYLOT}:${account}: navvi drives Pylot boxes on ${ROUTES.join(", ")} only; "${route}" was not tried, and no other route was`);
  }
  return { route, recipe };
}

/** The directory of the navvi package this file belongs to: two levels up in the source tree, three in the built one. */
function findPackageRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let level = 0; level < 4; level++) {
    try {
      if ((JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: string }).name === "navvi") return dir;
    } catch {
      // No package.json here, or not one that can be read: look one level up.
    }
    dir = dirname(dir);
  }
  throw new ProviderError(`--provider ${PYLOT} puts navvi's own package in the box, and its package.json was not found above ${fileURLToPath(import.meta.url)}`);
}

/** The built files the box runs, relative to the package. */
const GUEST_ENTRY = "dist/src/mcp/pylot-guest.js";
const CLI_ENTRY = "dist/bin/cli.js";

/**
 * Copies what `npm pack` would carry (`files` of package.json, and
 * package.json) into a new directory, and answers with it. `node_modules` is
 * not among them: the box installs the dependencies itself.
 */
function stagePackage(root: string): string {
  for (const needed of [GUEST_ENTRY, CLI_ENTRY]) {
    if (!existsSync(join(root, needed))) throw new ProviderError(`--provider ${PYLOT} puts the built navvi in the box, and ${needed} is missing in ${root}; build it first (npm run build)`);
  }
  const listed = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { files?: string[] }).files ?? [];
  const stage = mkdtempSync(join(tmpdir(), "navvi-pylot-"));
  for (const entry of new Set(["package.json", ...listed])) {
    if (existsSync(join(root, entry))) cpSync(join(root, entry), join(stage, "navvi", entry), { recursive: true });
  }
  return stage;
}

class PylotSession implements HostedSession {
  readonly provider = PYLOT;
  readonly expiry: Expiry;
  private readonly starting: Promise<HostedNavvi>;
  private receipt: Promise<CloseReceipt> | undefined;
  private closed = false;
  private forward: ChildProcess | undefined;
  private calls = 0;

  constructor(
    readonly id: string,
    readonly account: string,
    private readonly box: { route: string; port: number; createdAt: number; expiresAt: number; askedAt: number; stage: string },
    private readonly request: HostRequest,
    private readonly cli: (args: string[], limitMs: number) => Promise<Said>,
    private readonly command: string,
    private readonly waits: PylotWaits,
    private readonly browserDownload: string,
    private readonly now: () => number,
  ) {
    this.expiry = { idleMs: null, leaseMs: box.expiresAt - box.createdAt };
    this.starting = this.start();
    // A start that failed is reported by `ready`; nobody may be waiting for it yet.
    this.starting.catch(() => undefined);
  }

  ready(): Promise<HostedNavvi> {
    return this.starting;
  }

  close(cause: CloseCause): Promise<CloseReceipt> {
    return (this.receipt ??= this.end(cause));
  }

  private leaseEnd(): string {
    return new Date(this.box.expiresAt).toISOString();
  }

  /** A `pylot devbox` command that has to succeed for the start to go on. */
  private async step(what: string, args: string[], limitMs: number): Promise<Said> {
    if (this.closed) throw new Error("the session was closed while its box was starting");
    const said = await this.cli(args, limitMs);
    if (said.code !== 0) throw new Error(`${what}: ${firstLine(said)}`);
    return said;
  }

  /** Whole seconds of lease that are left, less a margin for the command to be sent. */
  private secondsLeft(): number {
    return Math.floor((this.box.expiresAt - this.now()) / 1000) - 5;
  }

  /** Starts a command in the box that Pylot tracks, and answers with its turn id. */
  private async submit(what: string, seconds: number, argv: string[]): Promise<string> {
    const left = this.secondsLeft();
    if (left < 30) throw new Error(`${what}: the box's lease ends at ${this.leaseEnd()}, too soon to start`);
    const said = await this.step(what, ["submit-exec", this.id, String(Math.min(seconds, left)), "--", ...argv], this.waits.controlMs);
    const turn = said.stdout.trim().split(/\s+/).pop() ?? "";
    if (!UUID.test(turn)) throw new Error(`${what}: pylot did not name the command it started`);
    return turn;
  }

  private async start(): Promise<HostedNavvi> {
    const { id, box, request, waits } = this;
    const dest = `/tmp/navvi-${id.slice(0, 8)}`;

    // The package, then its dependencies and the browser, installed by the box from the registry it can reach.
    await this.step("navvi's package could not be copied into the box", ["push", id, join(box.stage, "navvi"), dest], waits.pushMs);
    const install = await this.submit("navvi could not be installed in the box", waits.provisionSeconds, ["sh", "-c", `cd ${dest} && NAVVI_SKIP_BROWSER_DOWNLOAD=1 npm install --omit=dev --no-audit --no-fund && ${this.browserDownload}`]);
    const installed = await this.cli(["wait", id, install], (waits.provisionSeconds + 30) * 1000);
    if (installed.code !== 0) throw new Error(`navvi could not be installed in the box (exit code ${installed.code}): ${installed.stderr.trim().split("\n").pop()?.slice(0, 300) || installed.stdout.trim().split("\n").pop()?.slice(0, 300) || "the install said nothing"}`);

    // The same grant and the same browser, for the navvi in the box to parse and hold. The secret goes in a file, never in a command line.
    const secret = randomBytes(32).toString("base64url");
    const config: GuestConfig = {
      port: box.port,
      secret,
      argv: [`${dest}/${CLI_ENTRY}`, "mcp", "--provider", "local-process", "--browser", request.browser, ...request.allowOrigins.flatMap((origin) => ["--allow-origin", origin]), ...request.allowPrivateHosts.flatMap((host) => ["--allow-private-host", host])],
    };
    const configFile = join(box.stage, "guest.json");
    writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
    try {
      await this.step("the session's settings could not be copied into the box", ["push", id, configFile, `${dest}.json`], waits.pushMs);
    } finally {
      rmSync(configFile, { force: true });
    }
    // It runs for as long as the lease does.
    const guest = await this.submit("navvi could not be started in the box", 3_600, ["node", `${dest}/${GUEST_ENTRY}`, `${dest}.json`]);

    const url = await this.openForward();
    const rpc = async (method: string, params: unknown, limitMs: number, notification = false): Promise<unknown> => {
      const body = { jsonrpc: "2.0", method, params, ...(notification ? {} : { id: ++this.calls }) };
      const response = await fetch(`${url}/rpc`, { method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(limitMs) });
      if (!response.ok) throw new Error(`the box answered ${response.status}`);
      const answer = (await response.json()) as { result?: unknown; error?: { message?: string } };
      if (answer.error !== undefined) throw new Error(`${method} was refused: ${answer.error.message ?? "no reason given"}`);
      return answer.result;
    };

    // Ready is the navvi in the box answering a tool listing. A box that is up has not answered anything.
    const deadline = Date.now() + waits.readyMs;
    let last = "it did not answer";
    for (;;) {
      if (this.closed) throw new Error("the session was closed while its box was starting");
      try {
        await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "navvi-relay", version: "1" } }, 15_000);
        await rpc("notifications/initialized", {}, 15_000, true);
        const listing = (await rpc("tools/list", {}, 15_000)) as { tools?: Array<{ name?: string }> };
        const names = (listing.tools ?? []).map((tool) => tool.name);
        if (names.length !== 1 || names[0] !== "navigate") throw new ProviderError(`the navvi in the box lists ${names.join(", ") || "no tool"}, and this server has navigate alone`);
        break;
      } catch (error) {
        if (error instanceof ProviderError) throw error;
        last = message(error);
        if (Date.now() >= deadline) {
          const turns = await this.cli(["turns", id], waits.controlMs).catch(() => undefined);
          let turn: { status?: string; exec?: { exitCode?: number } } | undefined;
          try {
            turn = (JSON.parse(turns?.stdout ?? "[]") as Array<{ id?: string; status?: string; exec?: { exitCode?: number } }>).find((entry) => entry.id === guest);
          } catch {
            turn = undefined;
          }
          const state = turn === undefined ? "" : `; Pylot says its command is ${turn.status ?? "unknown"}${turn.exec?.exitCode === undefined ? "" : ` with exit code ${turn.exec.exitCode}`}`;
          throw new Error(`the navvi in the box did not answer a tool listing within ${Math.round(waits.readyMs / 1000)} s of being started (${last})${state}`);
        }
        await new Promise((tick) => setTimeout(tick, 1_000));
      }
    }
    request.log(`${PYLOT}: box ${id} is ready, ${Math.round((Date.now() - box.askedAt) / 1000)} s after it was asked for; its lease ends at ${this.leaseEnd()}`);

    return {
      navigate: async (call: NavigateRequest): Promise<NavigateResult> => {
        // The lease was returned at launch: it is checked before every call, and no call outlives it.
        const left = box.expiresAt - this.now();
        if (left <= 0) throw new Error(`the box's lease ended at ${this.leaseEnd()}`);
        let result: { isError?: boolean; structuredContent?: unknown; content?: Array<{ text?: string }> };
        try {
          result = (await rpc("tools/call", { name: "navigate", arguments: call }, Math.min(waits.callMs, left + 5_000))) as typeof result;
        } catch (error) {
          throw new Error(`the navvi in the box did not answer: ${message(error)}`);
        }
        if (result?.isError === true || result?.structuredContent === undefined) throw new Error(`the navvi in the box answered with an error: ${(result?.content?.[0]?.text ?? "no text").slice(0, 300)}`);
        return result.structuredContent as NavigateResult;
      },
    };
  }

  /** Starts `pylot devbox forward` and answers with the loopback address it prints. */
  private async openForward(): Promise<string> {
    if (this.closed) throw new Error("the session was closed while its box was starting");
    const child = spawn(this.command, ["devbox", "--provider", this.box.route, "forward", this.id, String(this.box.port)], { stdio: ["ignore", "pipe", "pipe"] });
    this.forward = child;
    return new Promise<string>((found, failed) => {
      let out = "";
      let err = "";
      const timer = setTimeout(() => failed(new Error(`pylot's forward did not give an address within ${Math.round(this.waits.forwardMs / 1000)} s`)), this.waits.forwardMs);
      child.stdout?.on("data", (chunk) => {
        out += chunk;
        const address = /^http:\/\/127\.0\.0\.1:\d+$/m.exec(out)?.[0];
        if (address === undefined) return;
        clearTimeout(timer);
        found(address);
      });
      child.stderr?.on("data", (chunk) => (err += chunk));
      child.once("error", (error) => {
        clearTimeout(timer);
        failed(new Error(`pylot's forward could not start: ${error.message}`));
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        failed(new Error(`pylot's forward ended: ${firstLine({ code: code ?? 1, stdout: "", stderr: err })}`));
      });
    });
  }

  private async status(): Promise<BoxRecord> {
    const said = await this.cli(["status", this.id, "--json"], this.waits.controlMs);
    if (said.code !== 0) throw new Error(firstLine(said));
    return JSON.parse(said.stdout) as BoxRecord;
  }

  /** Stops the box and writes the receipt from Pylot's own record of it: its state, when it stopped and why. */
  private async end(cause: CloseCause): Promise<CloseReceipt> {
    this.closed = true;
    this.forward?.kill("SIGTERM");
    rmSync(this.box.stage, { recursive: true, force: true });
    const facts = { provider: PYLOT, account: this.account, session: this.id };
    const recorded = (box: BoxRecord): string =>
      box.endReason === undefined && box.stoppedAt === undefined ? `Pylot says the box is ${box.state ?? "in no state it names"} and has recorded no stop yet` : `Pylot recorded ${box.endReason ?? "no reason"} at ${box.stoppedAt ?? "no time"}`;
    const fate = (box: BoxRecord | undefined): BrowserFate => (box?.state === "terminated" ? "ended" : "unknown");

    let before: BoxRecord | undefined;
    let unread = "";
    try {
      before = await this.status();
      // A box whose lease is over is stopped a few seconds later: wait for the record of it.
      for (const until = Date.now() + this.waits.settleMs; before.state === "terminating" && Date.now() < until; ) {
        await new Promise((tick) => setTimeout(tick, 1_000));
        before = await this.status();
      }
    } catch (error) {
      unread = message(error);
    }
    if (before?.state === "terminated" || before?.state === "terminating") {
      // It had ended before this close: the receipt says who ended it, not who noticed.
      return { ...facts, endedBy: "provider", reason: `the box had ended before this close: ${recorded(before)} (${cause.reason})`, closedAt: before.stoppedAt ?? new Date().toISOString(), browser: fate(before) };
    }

    const down = await this.cli(["down", this.id], this.waits.controlMs);
    let after: BoxRecord | undefined;
    try {
      after = await this.status();
    } catch (error) {
      unread = message(error);
    }
    if (after?.state === "terminated") {
      // A lease that ran out in the same moment is Pylot's stop, not this one.
      const own = after.endReason === undefined || after.endReason === "operator_stop";
      return { ...facts, endedBy: own ? cause.by : "provider", reason: `${cause.reason}; ${recorded(after)}`, closedAt: after.stoppedAt ?? new Date().toISOString(), browser: "ended" };
    }
    const why = down.code !== 0 ? firstLine(down) : after === undefined ? `its record could not be read: ${unread}` : `its state is ${after.state ?? "not given"}`;
    return { ...facts, endedBy: cause.by, reason: `${cause.reason}; pylot did not confirm that the box stopped (${why}). Its lease ends at ${this.leaseEnd()}`, closedAt: new Date().toISOString(), browser: "unknown" };
  }
}

export function pylot(options: PylotOptions): HostedProvider {
  const command = options.command ?? "pylot";
  const waits = { ...WAITS, ...options.waits };
  return {
    name: PYLOT,
    account: "required",
    browsers: ["camoufox", "chromium"],
    accepts: (account) => void parseAccount(account),
    async host(request) {
      const { route, recipe } = parseAccount(request.account);
      const cli = (args: string[], limitMs: number): Promise<Said> =>
        new Promise<Said>((done, failed) => {
          const child = spawn(command, ["devbox", "--provider", route, ...args], { stdio: ["ignore", "pipe", "pipe"] });
          let stdout = "";
          let stderr = "";
          const timer = setTimeout(() => child.kill("SIGKILL"), limitMs);
          child.stdout.on("data", (chunk) => (stdout += chunk));
          child.stderr.on("data", (chunk) => (stderr += chunk));
          child.once("error", (error: NodeJS.ErrnoException) => {
            clearTimeout(timer);
            failed(new ProviderError(error.code === "ENOENT" ? `--provider ${PYLOT} drives the ${command} command, and it was not found on this machine. Nothing else was tried` : `the ${command} command could not be run: ${error.message}`));
          });
          child.once("close", (code, signal) => {
            clearTimeout(timer);
            done({ code: code ?? 1, stdout, stderr: signal === "SIGKILL" ? `${stderr}\nerror: no answer within ${Math.round(limitMs / 1000)} s` : stderr });
          });
        });
      const untried = `No box was started, and no other provider, route or recipe was tried`;
      const stage = stagePackage(options.packageRoot ?? findPackageRoot());
      try {
        const askedAt = Date.now();
        const listed = await cli(["recipes"], waits.controlMs);
        if (listed.code !== 0) throw new ProviderError(`pylot could not list its recipes on ${route}: ${firstLine(listed)}. ${untried}`);
        let recipes: Record<string, { previewPort?: number; browser?: string }>;
        try {
          recipes = JSON.parse(listed.stdout) as typeof recipes;
        } catch {
          throw new ProviderError(`pylot's list of recipes on ${route} could not be read. ${untried}`);
        }
        const entry = recipes[recipe];
        if (entry === undefined) throw new ProviderError(`pylot on ${route} has no recipe "${recipe}" (it has ${Object.keys(recipes).join(", ") || "none"}). ${untried}`);
        if (!entry.browser) throw new ProviderError(`the recipe "${recipe}" is not a browser recipe, by Pylot's own list. ${untried}`);
        const port = entry.previewPort;
        if (port === undefined || !Number.isInteger(port)) throw new ProviderError(`the recipe "${recipe}" declares no preview port, and that port is the only way into a box. ${untried}`);

        // The label is how a box whose id was lost would be found.
        const up = await cli(["up", recipe, "--label", `navvi-${randomUUID().slice(0, 8)}`], waits.upMs);
        const id = up.stdout.trim().split(/\s+/).pop() ?? "";
        const stopLeft = async (left: string | undefined): Promise<string> => {
          if (left === undefined) return "No box was started";
          const down = await cli(["down", left], waits.controlMs).catch(() => undefined);
          return down?.code === 0 ? `The box it had started, ${left}, was stopped` : `The box it had started, ${left}, could not be stopped and runs until its lease ends`;
        };
        if (up.code !== 0 || !UUID.test(id)) {
          // A start that failed can have left a box behind; Pylot names it as it starts it.
          const left = /Starting ([0-9a-f-]{36})/.exec(up.stderr)?.[1];
          throw new ProviderError(`pylot did not start a box on ${request.account}: ${firstLine(up)}. ${await stopLeft(left)}, and nothing else was tried`);
        }
        let record: BoxRecord;
        try {
          const said = await cli(["status", id, "--json"], waits.controlMs);
          if (said.code !== 0) throw new Error(firstLine(said));
          record = JSON.parse(said.stdout) as BoxRecord;
          if (Number.isNaN(Date.parse(record.createdAt ?? "")) || Number.isNaN(Date.parse(record.expiresAt ?? ""))) throw new Error("it gives no lease");
        } catch (error) {
          throw new ProviderError(`pylot started box ${id} and its record could not be read (${message(error)}), so its lease is not known. ${await stopLeft(id)}, and nothing else was tried`);
        }
        const box = { route, port, createdAt: Date.parse(record.createdAt!), expiresAt: Date.parse(record.expiresAt!), askedAt, stage };
        request.log(`${PYLOT}: box ${id} was started on ${request.account}; its lease ends at ${record.expiresAt}`);
        return new PylotSession(id, request.account, box, request, cli, command, waits, options.browserDownload(request.browser), options.now ?? Date.now);
      } catch (error) {
        rmSync(stage, { recursive: true, force: true });
        throw error;
      }
    },
  };
}
