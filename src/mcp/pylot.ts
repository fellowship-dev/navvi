import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserName } from "../input/schema.js";
import type { BrowserFate } from "./driver.js";
import type { NavigateRequest, NavigateResult } from "./navigator.js";
import { proofOf, sessionKeys, sessionSecret, type GuestConfig } from "./pylot-guest.js";
import { OWN_BROWSERS, ProviderError, type CloseCause, type CloseReceipt, type EndedBy, type Expiry, type HostRequest, type HostedNavvi, type HostedProvider, type HostedSession } from "./provider.js";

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
 * credential of this machine is sent to the box. A recipe that Pylot gives
 * credentials of its own (a credential profile, or declared bindings) is
 * refused: a browser is put only in a box that holds none.
 *
 * The way in is `pylot devbox forward`, which carries HTTP to the one port a
 * recipe declares and is refused without the operator's token. `pylot-guest`
 * puts the stdio of `navvi mcp` behind that port, and answers only to messages
 * proved with a secret the two sides derive from a key exchange. The secret
 * itself is never sent or stored.
 */
export const PYLOT = "pylot";

/** The credential profiles of a box that holds no credential, in Pylot's list of recipes. */
const BARE_PROFILES = ["fixture", "none"];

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

type Cli = (args: string[], limitMs: number, stop?: AbortSignal) => Promise<Said>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * What another program said, made fit for a message, a receipt or a log: one
 * line, cut short, and with what could be a credential taken out. Three shapes
 * go: a value after `bearer` or `basic`; everything after a field that is
 * named like a credential and is followed by `=` or `:`, quoted or not,
 * whatever the value looks like; the user name and password of an address; and
 * any long run of key-like characters that is not a box's id.
 */
export function plain(text: string): string {
  return text
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\b(bearer|basic)\s+\S+/gi, "$1 [removed]")
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1[removed]@")
    .replace(/(["']?[\w-]*(?:token|secret|password|passwd|key|authorization|credential|cookie|session)[\w-]*["']?\s*[=:]).*$/i, "$1 [the rest of this line was removed]")
    .replace(/[A-Za-z0-9_+=-]{32,}/g, (run) => (UUID.test(run) ? run : "[removed]"))
    .trim()
    .slice(0, 300);
}

/**
 * What a failed command said went wrong, as a line for a message, not a log:
 * the last line Pylot marked `error:`, and when there is none, the first line
 * that is not its progress (`Starting <id>`, `Turn <id>`).
 */
function firstLine(said: Said): string {
  const lines = `${said.stderr}\n${said.stdout}`.split("\n").map((part) => part.trim()).filter((part) => part !== "");
  const line = [...lines].reverse().find((part) => /^error:/i.test(part)) ?? lines.find((part) => !part.startsWith("Turn ") && !part.startsWith("Starting ")) ?? `exit code ${said.code}`;
  return plain(line.replace(/^error:\s*/i, ""));
}

const message = (error: unknown): string => plain(error instanceof Error ? (error.message.split("\n")[0] ?? error.message) : String(error));

/** What Pylot's record says of a stop, and what it leaves out. */
function recorded(box: BoxRecord): string {
  if (box.endReason !== undefined && box.stoppedAt !== undefined) return `Pylot recorded ${plain(box.endReason)} at ${plain(box.stoppedAt)}`;
  if (box.stoppedAt !== undefined) return `Pylot recorded the stop at ${plain(box.stoppedAt)} and no reason for it`;
  const state = `Pylot says the box is ${plain(box.state ?? "in no state it names")}`;
  return box.endReason !== undefined ? `${state}, with ${plain(box.endReason)} as the reason and no time; closedAt is when navvi read that` : `${state} and recorded neither a reason nor a time; closedAt is when navvi read that`;
}

/** Pylot's record of a box, or why there is none to go by: `gone` when Pylot says it has no such box. */
async function look(cli: Cli, id: string, limitMs: number): Promise<{ record?: BoxRecord; gone?: true; why?: string }> {
  let said: Said;
  try {
    said = await cli(["status", id, "--json"], limitMs);
  } catch (error) {
    return { why: message(error) };
  }
  if (said.code !== 0) {
    const why = firstLine(said);
    return /^No \w+ devbox matches/i.test(why) ? { gone: true, why } : { why };
  }
  try {
    const record = JSON.parse(said.stdout) as BoxRecord;
    if (record === null || typeof record !== "object") return { why: "its record is not one" };
    // A time that is not one is a time the record does not give.
    if (typeof record.stoppedAt !== "string" || Number.isNaN(Date.parse(record.stoppedAt))) delete record.stoppedAt;
    return { record };
  } catch {
    return { why: "its record could not be read" };
  }
}

/** `down`, as what it said: a command that could not be run is a stop that was not confirmed. */
async function down(cli: Cli, id: string, limitMs: number): Promise<Said> {
  return cli(["down", id], limitMs).catch((error: unknown) => ({ code: 1, stdout: "", stderr: message(error) }));
}

/** The route and the recipe in `account`. Throws when it is not written `<route>/<recipe>` or names a route this file does not drive. */
function parseAccount(account: string): { route: string; recipe: string } {
  const match = /^([A-Za-z0-9-]+)\/([a-z][a-z0-9-]{0,47})$/.exec(account);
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
/** The files the build copies as they are, beside the ones it compiles (`scripts/copy-assets.mjs`). */
const COPIED_ASSETS: readonly string[] = ["dist/src/browser/snapshot.inject.js"];

/**
 * Whether the build made this file of a directory the package lists: a
 * compiled file beside the source map that names it, that map beside its
 * compiled file, or one of the files the build copies. A file somebody left
 * there has no map that names it.
 */
function built(root: string, name: string): boolean {
  if (COPIED_ASSETS.includes(name)) return true;
  if (name.endsWith(".js.map")) return existsSync(join(root, name.slice(0, -".map".length)));
  if (!name.endsWith(".js")) return false;
  try {
    return (JSON.parse(readFileSync(join(root, `${name}.map`), "utf8")) as { file?: unknown }).file === basename(name);
  } catch {
    return false;
  }
}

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
  // A file the package names is copied as it is. In a directory it names, only what the build makes is expected: compiled files
  // with their maps, and what the build copies. Anything else there may be a local file that was never meant to leave this machine,
  // and nothing is copied past it.
  const carry = (from: string, to: string, name: string, inside: boolean): void => {
    const kind = lstatSync(from);
    if (kind.isDirectory()) {
      mkdirSync(to, { recursive: true });
      for (const child of readdirSync(from)) carry(join(from, child), join(to, child), `${name}/${child}`, true);
      return;
    }
    if (!kind.isFile() || (inside && !built(root, name))) {
      throw new ProviderError(`--provider ${PYLOT} copies the built navvi into the box, and ${name} in ${root} is not a file the build makes. Nothing was copied and no box was started; remove it, or build into a clean directory`);
    }
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
  };
  try {
    for (const entry of new Set(["package.json", ...listed])) {
      if (existsSync(join(root, entry))) carry(join(root, entry), join(stage, "navvi", entry), entry, false);
    }
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
  return stage;
}

class PylotSession implements HostedSession {
  readonly provider = PYLOT;
  readonly endpoint = null;
  readonly expiry: Expiry;
  private readonly starting: Promise<HostedNavvi>;
  private receipt: Promise<CloseReceipt> | undefined;
  private closed = false;
  /** Ends whatever the start is waiting for, when the session is closed under it. */
  private readonly stopping = new AbortController();
  private forward: ChildProcess | undefined;
  /** Why a stop was not confirmed, with the lease and the command that stops the box. */
  private doubt: string | undefined;
  private calls = 0;
  /** How many messages were sent to the box: each is proved with its own count. */
  private sent = 0;

  constructor(
    readonly id: string,
    readonly account: string,
    private readonly box: { route: string; port: number; createdAt: number; expiresAt: number; askedAt: number; stage: string },
    private readonly request: HostRequest,
    private readonly cli: Cli,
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
    return (this.receipt ??= this.end(cause).then((receipt) => {
      // Nobody may read this receipt: a stop that was not confirmed is said where the operator reads, when it is known.
      // The line is made of what navvi knows (the box, why the stop is not confirmed, the lease, the command), not of the cause it was given.
      if (receipt.browser !== "ended") this.say(`box ${this.id} was not confirmed stopped: ${this.doubt ?? "pylot did not confirm that the box stopped"}`);
      return receipt;
    }));
  }

  /** A line for the operator. A log that fails does not fail the session. */
  private say(line: string): void {
    try {
      this.request.log(`${PYLOT}: ${line}`);
    } catch {
      // Nothing to do about a log that cannot be written.
    }
  }

  private leaseEnd(): string {
    return new Date(this.box.expiresAt).toISOString();
  }

  /** The time a step of the start may take: its own limit, and never past the end of the lease. A lease that is over fails the step. */
  private inLease(what: string, limitMs: number): number {
    const left = this.box.expiresAt - this.now();
    if (left <= 0) throw new Error(`${what}: the box's lease ended at ${this.leaseEnd()}`);
    return Math.min(limitMs, left);
  }

  /** A `pylot devbox` command that has to succeed for the start to go on. */
  private async step(what: string, args: string[], limitMs: number): Promise<Said> {
    if (this.closed) throw new Error("the session was closed while its box was starting");
    const said = await this.cli(args, this.inLease(what, limitMs), this.stopping.signal);
    if (this.closed) throw new Error("the session was closed while its box was starting");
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
    const installed = await this.cli(["wait", id, install], this.inLease("navvi could not be installed in the box", (waits.provisionSeconds + 30) * 1000), this.stopping.signal);
    if (this.closed) throw new Error("the session was closed while its box was starting");
    if (installed.code !== 0) throw new Error(`navvi could not be installed in the box (exit code ${installed.code}): ${plain(installed.stderr.trim().split("\n").pop() || installed.stdout.trim().split("\n").pop() || "the install said nothing")}`);

    // The same grant and the same browser, for the navvi in the box to parse and hold. Nothing in this file is a secret:
    // Pylot copies a file through command lines in the box, so the session's secret is derived on both sides instead.
    const keys = sessionKeys();
    let secret: string | undefined;
    const config: GuestConfig = {
      port: box.port,
      key: keys.shown,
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
    const within = (limitMs: number): AbortSignal => AbortSignal.any([this.stopping.signal, AbortSignal.timeout(limitMs)]);
    const rpc = async (method: string, params: unknown, limitMs: number, notification = false): Promise<unknown> => {
      // One limit for the whole call: the key, when it is still to be fetched, and the message share it.
      const until = Date.now() + limitMs;
      const rest = (): number => Math.max(1, until - Date.now());
      if (secret === undefined) {
        // The guest's public half; with this side's private half it gives the secret both sides prove messages with.
        const shown = await fetch(`${url}/key`, { signal: within(rest()) });
        if (!shown.ok) throw new Error(`the box answered ${shown.status}`);
        const theirs = ((await shown.json()) as { key?: unknown }).key;
        if (typeof theirs !== "string") throw new Error("the box gave no key");
        secret = sessionSecret(keys.privateKey, theirs);
      }
      const body = JSON.stringify({ jsonrpc: "2.0", method, params, ...(notification ? {} : { id: ++this.calls }) });
      // The secret stays here: what travels is a count and a digest of this message under it.
      const response = await fetch(`${url}/rpc`, { method: "POST", headers: { authorization: proofOf(secret, ++this.sent, body), "content-type": "application/json" }, body, signal: within(rest()) });
      if (!response.ok) throw new Error(`the box answered ${response.status}`);
      const answer = (await response.json()) as { result?: unknown; error?: { message?: string } };
      if (answer.error !== undefined) throw new Error(`${method} was refused: ${plain(answer.error.message ?? "no reason given")}`);
      return answer.result;
    };

    // Ready is the navvi in the box answering a tool listing. A box that is up has not answered anything.
    const deadline = Date.now() + waits.readyMs;
    let last = "it did not answer";
    // A box whose lease is over answers nothing that can be used: the wait for its navvi ends with the lease.
    const leaseOver = (): Error => new Error(`the box's lease ended at ${this.leaseEnd()}, before the navvi in it answered a tool listing`);
    for (;;) {
      if (this.closed) throw new Error("the session was closed while its box was starting");
      // What is left of the lease is read before each request: none of them waits past its end.
      const left = (): number => {
        const ms = box.expiresAt - this.now();
        if (ms <= 0) throw leaseOver();
        return Math.min(15_000, ms);
      };
      try {
        await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "navvi-relay", version: "1" } }, left());
        await rpc("notifications/initialized", {}, left(), true);
        const listing = (await rpc("tools/list", {}, left())) as { tools?: Array<{ name?: string }> };
        const names = (listing.tools ?? []).map((tool) => tool.name);
        if (names.length !== 1 || names[0] !== "navigate") throw new ProviderError(`the navvi in the box lists ${plain(names.map(String).join(", ")) || "no tool"}, and this server has navigate alone`);
        break;
      } catch (error) {
        if (error instanceof ProviderError) throw error;
        if (this.closed) throw new Error("the session was closed while its box was starting");
        if (box.expiresAt - this.now() <= 0) throw leaseOver();
        last = message(error);
        if (Date.now() >= deadline) {
          // The lease was not over a line above: the look is cut to what is left of it, and ends with a close.
          const turns = await this.cli(["turns", id], Math.max(1, Math.min(waits.controlMs, box.expiresAt - this.now())), this.stopping.signal).catch(() => undefined);
          let turn: { status?: string; exec?: { exitCode?: number } } | undefined;
          try {
            turn = (JSON.parse(turns?.stdout ?? "[]") as Array<{ id?: string; status?: string; exec?: { exitCode?: number } }>).find((entry) => entry.id === guest);
          } catch {
            turn = undefined;
          }
          const state = turn === undefined ? "" : `; Pylot says its command is ${plain(String(turn.status ?? "unknown"))}${Number.isInteger(turn.exec?.exitCode) ? ` with exit code ${turn.exec!.exitCode}` : ""}`;
          throw new Error(`the navvi in the box did not answer a tool listing within ${Math.round(waits.readyMs / 1000)} s of being started (${last})${state}`);
        }
        await new Promise((tick) => setTimeout(tick, Math.max(0, Math.min(1_000, box.expiresAt - this.now()))));
      }
    }
    // A close that came while the listing was on its way is not followed by "ready", and neither is the end of the lease.
    if (this.closed) throw new Error("the session was closed while its box was starting");
    if (box.expiresAt - this.now() <= 0) throw leaseOver();
    this.say(`box ${id} is ready, ${Math.round((Date.now() - box.askedAt) / 1000)} s after it was asked for; its lease ends at ${this.leaseEnd()}`);

    return {
      navigate: async (call: NavigateRequest): Promise<NavigateResult> => {
        if (this.closed) throw new Error("the session was closed");
        // The lease was returned at launch: it is checked before every call, and a call is given up when it ends.
        const left = box.expiresAt - this.now();
        if (left <= 0) throw new Error(`the box's lease ended at ${this.leaseEnd()}`);
        let result: { isError?: boolean; structuredContent?: unknown; content?: Array<{ text?: string }> };
        try {
          result = (await rpc("tools/call", { name: "navigate", arguments: call }, Math.min(waits.callMs, left))) as typeof result;
        } catch (error) {
          throw new Error(`the navvi in the box did not answer: ${message(error)}`);
        }
        if (result?.isError === true || result?.structuredContent === undefined) throw new Error(`the navvi in the box answered with an error: ${plain(result?.content?.[0]?.text ?? "no text")}`);
        return result.structuredContent as NavigateResult;
      },
    };
  }

  /** Starts `pylot devbox forward` and answers with the loopback address it prints. */
  private async openForward(): Promise<string> {
    if (this.closed) throw new Error("the session was closed while its box was starting");
    const limitMs = this.inLease("pylot's forward could not be opened", this.waits.forwardMs);
    const child = spawn(this.command, ["devbox", "--provider", this.box.route, "forward", this.id, String(this.box.port)], { stdio: ["ignore", "pipe", "pipe"] });
    this.forward = child;
    return new Promise<string>((found, failed) => {
      let out = "";
      let err = "";
      const timer = setTimeout(() => failed(new Error(`pylot's forward did not give an address within ${Math.round(limitMs / 1000)} s`)), limitMs);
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

  /**
   * Stops the box and writes the receipt from Pylot's own record of it: its
   * state, when it stopped and why. What the record does not say, the receipt
   * does not say either: the browser is `ended` only for a box Pylot records as
   * terminated. It does not throw; a close that failed is a receipt that says so.
   */
  private async end(cause: CloseCause): Promise<CloseReceipt> {
    this.closed = true;
    this.stopping.abort();
    this.forward?.kill("SIGTERM");
    // The start ends first, so that nothing of it runs after the box is stopped.
    await this.starting.catch(() => undefined);
    const facts = { provider: PYLOT, account: this.account, session: this.id };
    const observed = (): string => new Date().toISOString();
    const unconfirmed = (by: EndedBy, why: string): CloseReceipt => {
      this.doubt = `pylot did not confirm that the box stopped (${why}). Its lease ends at ${this.leaseEnd()}; closedAt is when navvi last looked. Stop it with: ${this.command} devbox --provider ${this.box.route} down ${this.id}`;
      return { ...facts, endedBy: by, reason: `${cause.reason}; ${this.doubt}`, closedAt: observed(), browser: "unknown" };
    };
    try {
      // The copy on this machine goes first, and a failure to remove it does not keep the box from being stopped.
      try {
        rmSync(this.box.stage, { recursive: true, force: true });
      } catch {
        // It stays in the temporary directory.
      }
      let seen = await look(this.cli, this.id, this.waits.controlMs);
      // A box whose lease is over is stopped a few seconds later: wait for the record of it.
      const waited = Date.now();
      while (seen.record?.state === "terminating" && Date.now() - waited < this.waits.settleMs) {
        await new Promise((tick) => setTimeout(tick, 1_000));
        seen = await look(this.cli, this.id, this.waits.controlMs);
      }
      const before = seen.record;
      if (before?.state === "terminated") {
        // This close did not stop it, and whether it had ended before the close began is not in the record: the receipt says who ended it, not who noticed.
        return { ...facts, endedBy: "provider", reason: `the box was not stopped by this close: ${recorded(before)} (${cause.reason})`, closedAt: before.stoppedAt ?? observed(), browser: "ended" };
      }
      // Pylot began this stop, not the close, and has not recorded it as done.
      if (before?.state === "terminating") return unconfirmed("provider", `Pylot was already stopping it, and had not recorded the stop ${Math.round((Date.now() - waited) / 1000)} s later`);

      const stop = await down(this.cli, this.id, this.waits.controlMs);
      const after = await look(this.cli, this.id, this.waits.controlMs);
      if (after.record?.state === "terminated") {
        // A lease that ran out in the same moment is Pylot's stop, not this one. An operator's stop is this one only if Pylot confirmed
        // this stop: the record does not say which operator stopped the box, and a stop whose answer was lost may or may not be it.
        const why = after.record.endReason;
        const own = stop.code === 0 && (why === undefined || why === "operator_stop");
        const other = stop.code !== 0 && why === "operator_stop" ? "; Pylot did not confirm this close's own stop, so the stop it recorded is not known to be this one" : "";
        return { ...facts, endedBy: own ? cause.by : "provider", reason: `${cause.reason}; ${recorded(after.record)}${other}`, closedAt: after.record.stoppedAt ?? observed(), browser: "ended" };
      }
      return unconfirmed(cause.by, stop.code !== 0 ? firstLine(stop) : after.record === undefined ? `its record could not be read: ${after.why ?? "no reason given"}` : `its state is ${plain(after.record.state ?? "not given")}`);
    } catch (error) {
      return unconfirmed(cause.by, `the close failed: ${message(error)}`);
    }
  }
}

export function pylot(options: PylotOptions): HostedProvider {
  const command = options.command ?? "pylot";
  const waits = { ...WAITS, ...options.waits };
  return {
    name: PYLOT,
    account: "required",
    hosts: "navvi",
    // The navvi in the box starts its browser itself, as `local-process` does here.
    browsers: OWN_BROWSERS,
    accepts: (account) => void parseAccount(account),
    async launch(request) {
      const { route, recipe } = parseAccount(request.account);
      const cli: Cli = (args, limitMs, stop) =>
        new Promise<Said>((done, failed) => {
          const child = spawn(command, ["devbox", "--provider", route, ...args], { stdio: ["ignore", "pipe", "pipe"] });
          let stdout = "";
          let stderr = "";
          let ended = "";
          const end = (why: string) => () => {
            ended = why;
            child.kill("SIGKILL");
          };
          const timer = setTimeout(end(`no answer within ${Math.round(limitMs / 1000)} s`), limitMs);
          const stopped = end("the session was closed");
          if (stop?.aborted) stopped();
          else stop?.addEventListener("abort", stopped, { once: true });
          child.stdout.on("data", (chunk) => (stdout += chunk));
          child.stderr.on("data", (chunk) => (stderr += chunk));
          child.once("error", (error: NodeJS.ErrnoException) => {
            clearTimeout(timer);
            failed(new ProviderError(error.code === "ENOENT" ? `--provider ${PYLOT} drives the ${command} command, and it was not found on this machine. Nothing else was tried` : `the ${command} command could not be run: ${error.message}`));
          });
          child.once("close", (code) => {
            clearTimeout(timer);
            stop?.removeEventListener("abort", stopped);
            // What the command had said stays: the id of a box is in it. Why it was ended comes last, marked as the error.
            done(ended === "" ? { code: code ?? 1, stdout, stderr } : { code: code === 0 || code === null ? 1 : code, stdout, stderr: `${stderr}\nerror: ${ended}` });
          });
        });
      const untried = `No box was started, and no other provider, route or recipe was tried`;
      /** A line for the operator. A log that fails does not fail the launch. */
      const say = (line: string): void => {
        try {
          request.log(`${PYLOT}: ${line}`);
        } catch {
          // Nothing to do about a log that cannot be written.
        }
      };
      // Everything that can fail on this machine fails before a box is asked for.
      const download = options.browserDownload(request.browser);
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
        const entry = recipes[recipe] as { previewPort?: number; browser?: string; profile?: string } | undefined;
        if (entry === undefined) throw new ProviderError(`pylot on ${route} has no recipe "${recipe}" (it has ${Object.keys(recipes).map(plain).join(", ") || "none"}). ${untried}`);
        if (!entry.browser) throw new ProviderError(`the recipe "${recipe}" is not a browser recipe, by Pylot's own list. ${untried}`);
        const port = entry.previewPort;
        if (port === undefined || !Number.isInteger(port)) throw new ProviderError(`the recipe "${recipe}" declares no preview port, and that port is the only way into a box. ${untried}`);
        // A browser reads pages that nobody here wrote: it goes only in a box that holds no credential.
        if (!BARE_PROFILES.includes(entry.profile ?? "")) throw new ProviderError(`the recipe "${recipe}" runs with Pylot's credential profile "${plain(entry.profile ?? "not given")}", and navvi puts a browser only in a box that holds no credential (profile ${BARE_PROFILES.join(" or ")}). ${untried}`);
        const bound = await cli(["recipes", "--secrets", recipe], waits.controlMs);
        let bindings: Record<string, unknown> | undefined;
        try {
          // A report that came with a failure is not taken for the report.
          const report = JSON.parse(bound.code === 0 ? bound.stdout : "") as { recipe?: string; bindings?: Record<string, unknown> };
          if (report.recipe === recipe && report.bindings !== null && typeof report.bindings === "object" && !Array.isArray(report.bindings)) bindings = report.bindings;
        } catch {
          bindings = undefined;
        }
        if (bindings === undefined) throw new ProviderError(`pylot did not say which credentials the recipe "${recipe}" is given (${firstLine(bound)}), so it is not known to hold none. ${untried}`);
        // Names only: Pylot's report has no values.
        if (Object.keys(bindings).length > 0) throw new ProviderError(`the recipe "${recipe}" is given credentials by Pylot (${Object.keys(bindings).map(plain).join(", ")}), and navvi puts a browser only in a box that holds none. ${untried}`);

        // The label is how a box whose id was lost would be found.
        const up = await cli(["up", recipe, "--label", `navvi-${randomUUID().slice(0, 8)}`], waits.upMs);
        const id = up.stdout.trim().split(/\s+/).pop() ?? "";
        const hint = (left: string): string => `if it runs, it runs until its lease ends; stop it with: ${command} devbox --provider ${route} down ${left}`;
        /** What became of the box a failed start may have left. Pylot names the id before it asks for the box, so the id alone is not a box. */
        const leftBehind = async (left: string | undefined): Promise<string> => {
          if (left === undefined) return "Pylot named no box, so none is known to have started";
          const seen = await look(cli, left, waits.controlMs);
          if (seen.gone) return `Pylot has no box under the id it had chosen (${left}): no box was started`;
          if (seen.record === undefined) return `Whether box ${left} was started could not be read (${seen.why ?? "no reason given"}); ${hint(left)}`;
          if (seen.record.state === "terminated") return `The box it had started, ${left}, is stopped: ${recorded(seen.record)}`;
          const stop = await down(cli, left, waits.controlMs);
          const after = await look(cli, left, waits.controlMs);
          if (after.record?.state === "terminated") return `The box it had started, ${left}, was stopped: ${recorded(after.record)}`;
          return `Box ${left} was started, and Pylot did not confirm that it stopped (${stop.code !== 0 ? firstLine(stop) : (after.why ?? `its state is ${plain(after.record?.state ?? "not given")}`)}); ${hint(left)}`;
        };
        if (up.code !== 0 || !UUID.test(id)) {
          const left = /Starting ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/.exec(up.stderr)?.[1];
          const failure = `pylot did not start a box on ${request.account}: ${firstLine(up)}. ${await leftBehind(left)}. No other provider, route or recipe was tried`;
          // Said here as well as in the failure: the caller that asked may have stopped waiting, and the box may be running.
          say(failure);
          throw new ProviderError(failure);
        }
        // From here a box runs. Until the session has it, whatever fails ends with the box stopped or named.
        try {
          const seen = await look(cli, id, waits.controlMs);
          const record = seen.record;
          if (record === undefined || Number.isNaN(Date.parse(record.createdAt ?? "")) || Number.isNaN(Date.parse(record.expiresAt ?? ""))) {
            throw new Error(`its record ${record === undefined ? `could not be read (${seen.why ?? "no reason given"})` : "gives no lease"}, so its lease is not known`);
          }
          const box = { route, port, createdAt: Date.parse(record.createdAt!), expiresAt: Date.parse(record.expiresAt!), askedAt, stage };
          say(`box ${id} was started on ${request.account}; its lease ends at ${new Date(Date.parse(record.expiresAt!)).toISOString()}`);
          return new PylotSession(id, request.account, box, request, cli, command, waits, download, options.now ?? Date.now);
        } catch (error) {
          const failure = `pylot started box ${id} and ${message(error)}. ${await leftBehind(id)}. No other provider, route or recipe was tried`;
          say(failure);
          throw new ProviderError(failure);
        }
      } catch (error) {
        try {
          rmSync(stage, { recursive: true, force: true });
        } catch {
          // The copy stays in the temporary directory; the failure that is passed on is the launch's.
        }
        throw error;
      }
    },
  };
}
