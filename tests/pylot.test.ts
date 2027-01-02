import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { browserPins } from "../bin/cli.js";
import { defaultBrowser } from "../src/input/schema.js";
import { builtInProviders } from "../src/mcp/index.js";
import type { NavigateResult } from "../src/mcp/navigator.js";
import { PROBE_URL } from "../src/mcp/gateway.js";
import { probeHosted } from "../src/mcp/probe.js";
import { chooseProvider, isHosted, type CloseReceipt, type HostRequest, type HostedProvider } from "../src/mcp/provider.js";
import { plain, pylot, type PylotOptions } from "../src/mcp/pylot.js";
import { sessionKeys, sessionSecret, startGuest, type Guest } from "../src/mcp/pylot-guest.js";
import { Relay } from "../src/mcp/relay.js";
import { cli, FALLBACK_SEEN, html, listen, REPO, type Site } from "./mcp-helpers.js";

/**
 * The `pylot` provider with the `pylot` command replaced by a stand-in
 * (`tests/fixtures/pylot-stub.mjs`): no cloud, no account. Every test has its
 * own stand-in directory; what the stand-in was run with is in `calls()`, and
 * its record of each box is what `pylot devbox status` would print.
 */

const ACCOUNT = "cloudflare/browser-box";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The stand-in's record of a box: what `pylot devbox status <id> --json` prints. */
interface StubBox {
  id: string;
  state: string;
  expiresAt: string;
  stoppedAt?: string;
  endReason?: string;
}

interface Stub {
  dir: string;
  /** A `pylot` command for a PATH or for `command`. */
  command: string;
  plan(plan: Record<string, unknown>): void;
  /** The commands the stand-in was run with, after `devbox --provider cloudflare`. */
  calls(): string[][];
  boxes(): StubBox[];
  box(id: string): StubBox;
  /** Rewrites a box's record, as Pylot would after something ended it. */
  rewrite(id: string, change: Record<string, unknown>): void;
  /** The methods the made-up navvi of a box was asked, in order. */
  asked(id: string): string[];
  /** The command line the navvi of a box was started with. */
  argv(id: string): string[];
  /** The secret the made-up navvi of a box answers to. */
  bearer(id: string): string;
  /** What `push` carried as files: where to, and their contents. */
  pushed(): Array<{ dest: string; contents: string }>;
  cleanup(): void;
}

function makeStub(): Stub {
  const dir = mkdtempSync(join(tmpdir(), "navvi-pylot-stub-"));
  const command = join(dir, "pylot");
  writeFileSync(command, `#!/bin/sh\nNAVVI_PYLOT_STUB='${dir}' exec '${process.execPath}' '${resolve(REPO, "tests/fixtures/pylot-stub.mjs")}' "$@"\n`);
  chmodSync(command, 0o755);
  // What the provider copies into a box: the two built files it checks for, and nothing to install.
  const pkg = join(dir, "package");
  mkdirSync(join(pkg, "dist/src/mcp"), { recursive: true });
  mkdirSync(join(pkg, "dist/bin"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "navvi", files: ["dist"] }));
  writeFileSync(join(pkg, "dist/src/mcp/pylot-guest.js"), "");
  writeFileSync(join(pkg, "dist/bin/cli.js"), "");
  const boxFile = (id: string) => join(dir, "boxes", `${id}.json`);
  const box = (id: string) => JSON.parse(readFileSync(boxFile(id), "utf8")) as StubBox;
  return {
    dir,
    command,
    plan: (plan) => writeFileSync(join(dir, "plan.json"), JSON.stringify(plan)),
    calls: () =>
      existsSync(join(dir, "calls.jsonl"))
        ? readFileSync(join(dir, "calls.jsonl"), "utf8").trim().split("\n").map((line) => (JSON.parse(line) as string[]).slice(3))
        : [],
    boxes: () => (existsSync(join(dir, "boxes")) ? readdirSync(join(dir, "boxes")).map((file) => box(file.replace(/\.json$/, ""))) : []),
    box,
    rewrite: (id, change) => writeFileSync(boxFile(id), JSON.stringify({ ...box(id), ...change })),
    asked: (id) => (existsSync(join(dir, `rpc-${id}.log`)) ? readFileSync(join(dir, `rpc-${id}.log`), "utf8").trim().split("\n") : []),
    argv: (id) => JSON.parse(readFileSync(join(dir, `argv-${id}.json`), "utf8")) as string[],
    bearer: (id) => readFileSync(join(dir, `bearer-${id}`), "utf8"),
    pushed: () => (existsSync(join(dir, "pushed.jsonl")) ? readFileSync(join(dir, "pushed.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { dest: string; contents: string }) : []),
    cleanup: () => {
      // Whatever a test left running: the made-up navvi of each box, and each forward.
      for (const file of readdirSync(dir)) {
        const pid = /^(guest|forward)-.*\.pid$/.exec(file) ? Number(readFileSync(join(dir, file), "utf8")) : undefined;
        if (pid === undefined) continue;
        try {
          process.kill(file.startsWith("guest") ? -pid : pid, "SIGKILL");
        } catch {
          // It had ended already.
        }
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** The provider on a stand-in, with waits short enough for a test. */
function provider(stub: Stub, over: Partial<PylotOptions> = {}): HostedProvider {
  return pylot({ browserDownload: (browser) => `echo download ${browser}`, command: stub.command, packageRoot: join(stub.dir, "package"), ...over, waits: { readyMs: 8_000, settleMs: 2_000, ...over.waits } });
}

function request(over: Partial<HostRequest> = {}): HostRequest & { lines: string[] } {
  const lines: string[] = [];
  return { browser: "chromium", account: ACCOUNT, allowOrigins: ["https://example.com", "http://127.0.0.1:4101"], allowPrivateHosts: ["127.0.0.1"], log: (line) => lines.push(line), lines, ...over };
}

const commands = (stub: Stub): string[] => stub.calls().map((call) => call[0]!);

let stub: Stub;
beforeEach(() => {
  stub = makeStub();
});
afterEach(() => stub.cleanup());

// ------------------------------------------------------ naming the provider

describe("naming the pylot provider", () => {
  it("is built in, is not a default, and needs its route and its recipe written out", () => {
    const providers = builtInProviders(browserPins());
    expect(providers.map((entry) => entry.name)).toEqual(["local-process", "pylot"]);
    expect(() => chooseProvider(undefined, providers)).toThrow(/there is no default provider \(available: local-process, pylot:<account>\)/);
    expect(() => chooseProvider("pylot", providers)).toThrow(/no default account; write --provider pylot:<account>/);
    const { provider: named, account } = chooseProvider(`pylot:${ACCOUNT}`, providers);
    expect(isHosted(named)).toBe(true);
    expect(account).toBe(ACCOUNT);
  });

  it.each([
    ["no account", ["--provider", "pylot"], /no default account; write --provider pylot:<account>/],
    ["a route with no recipe", ["--provider", "pylot:cloudflare"], /written pylot:<route>\/<recipe>; neither has a default/],
    ["a recipe with no route", ["--provider", "pylot:/browser-box"], /written pylot:<route>\/<recipe>/],
    ["a route it does not drive", ["--provider", "pylot:aws/browser-box"], /on cloudflare only; "aws" was not tried, and no other route was/],
    ["a window", ["--provider", `pylot:${ACCOUNT}`, "--headed"], /runs the browser on another machine, which cannot show it; leave out --headed/],
  ])("the command refuses %s with exit 2, before anything starts", async (_what, flags, said) => {
    const result = await cli(["mcp", ...flags, "--allow-origin", "https://example.com"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(said);
    expect(result.stdout).toBe("");
  });
});

// ------------------------------------------------------ a launch that fails

describe("a box that cannot be launched", () => {
  const blocked = async (over: Partial<PylotOptions> = {}, asked: Partial<HostRequest> = {}): Promise<NavigateResult> => {
    const named = provider(stub, over);
    const relay = new Relay({ start: () => named.launch(request(asked)) });
    return relay.navigate({ operation: "read", url: "https://example.com/" });
  };

  it("returns a failure when Pylot starts no box, and tries nothing else", async () => {
    stub.plan({ upFails: "The Worker did not accept this operator token, or the origin is wrong" });
    const result = await blocked();
    expect(result.outcome).toBe("blocked");
    // Pylot names the id it chose before it asks for the box. The id is looked up, and Pylot has no such box.
    expect(result.reason).toMatch(/^pylot did not start a box on cloudflare\/browser-box: The Worker did not accept this operator token, or the origin is wrong\. Pylot has no box under the id it had chosen \([0-9a-f-]{36}\): no box was started\. No other provider, route or recipe was tried$/);
    // Nothing was started, so there is nothing to end and no receipt.
    expect(result.receipt).toBeUndefined();
    expect(commands(stub)).toEqual(["recipes", "recipes", "up", "status"]);
    expect(commands(stub)).not.toContain("down");
    expect(stub.boxes()).toEqual([]);
  });

  it("does not say which it was when Pylot cannot be asked whether the box exists", async () => {
    stub.plan({ upFails: "The connection to the Worker failed (ECONNRESET)", upLeavesBox: true, statusFails: "The connection to the Worker failed (ECONNRESET)" });
    const result = await blocked();
    const [left] = stub.boxes();
    expect(result.reason).toContain(`Whether box ${left!.id} was started could not be read (The connection to the Worker failed (ECONNRESET)); if it runs, it runs until its lease ends; stop it with: ${stub.command} devbox --provider cloudflare down ${left!.id}. No other provider`);
  });

  it("names the box and how to stop it when the stop of a box a failed start left is not confirmed", async () => {
    stub.plan({ upFails: "The connection to the Worker failed (ECONNRESET)", upLeavesBox: true, downFails: "Cloudflare did not confirm shutdown of this devbox" });
    const result = await blocked();
    const [left] = stub.boxes();
    expect(left!.state).toBe("ready");
    expect(result.reason).toContain(`Box ${left!.id} was started, and Pylot did not confirm that it stopped (Cloudflare did not confirm shutdown of this devbox); if it runs, it runs until its lease ends; stop it with: ${stub.command} devbox --provider cloudflare down ${left!.id}. No other provider`);
    expect(commands(stub)).toEqual(["recipes", "recipes", "up", "status", "down", "status"]);
  });

  it("takes what could be a credential out of what Pylot said before it is repeated", async () => {
    const token = "pAt_9f8e7d6c5b4a39281706f5e4d3c2b1a0ffeeddcc";
    stub.plan({ upFails: `upstream refused: token=${token} (authorization: Bearer ${token})` });
    const result = await blocked();
    expect(result.reason).toContain("upstream refused: token=[removed]");
    expect(JSON.stringify(result)).not.toContain(token);
    expect(JSON.stringify(result)).not.toContain(token.slice(0, 16));
    // A box's id is not taken out, and a long key with no label is.
    expect(plain(`box 1d96dcbf-4e61-44d9-8da4-efbab1dd3c51 said ${token}\nsecond line`)).toBe("box 1d96dcbf-4e61-44d9-8da4-efbab1dd3c51 said [removed] second line");
  });

  it("stops the box a failed start left behind, and says so", async () => {
    stub.plan({ upFails: "The connection to the Worker failed (ECONNRESET)", upLeavesBox: true });
    const result = await blocked();
    expect(result.outcome).toBe("blocked");
    const [left] = stub.boxes();
    // The stop is read back from Pylot's record, not taken from the stop command's word.
    expect(result.reason).toContain(`The box it had started, ${left!.id}, was stopped: Pylot recorded operator_stop at ${left!.stoppedAt}. No other provider, route or recipe was tried`);
    expect(left).toMatchObject({ state: "terminated", endReason: "operator_stop" });
    expect(commands(stub)).toEqual(["recipes", "recipes", "up", "status", "down", "status"]);
  });

  it.each([
    ["is not on the Worker", "cloudflare/nowhere", /has no recipe "nowhere" \(it has browser-box, plain-box, closed-box, agent-box, keyed-box\)\. No box was started, and no other provider, route or recipe was tried/],
    ["has no browser", "cloudflare/plain-box", /"plain-box" is not a browser recipe, by Pylot's own list\. No box was started/],
    ["declares no port to forward", "cloudflare/closed-box", /"closed-box" declares no preview port, and that port is the only way into a box\. No box was started/],
    ["holds an agent's credentials", "cloudflare/agent-box", /"agent-box" runs with Pylot's credential profile "claude", and navvi puts a browser only in a box that holds no credential \(profile fixture or none\)\. No box was started/],
    ["is given a credential by Pylot", "cloudflare/keyed-box", /"keyed-box" is given credentials by Pylot \(RECIPE_API_KEY\), and navvi puts a browser only in a box that holds none\. No box was started/],
  ])("does not start a box for a recipe that %s", async (_what, account, said) => {
    const result = await blocked({}, { account });
    expect(result.outcome).toBe("blocked");
    expect(result.reason).toMatch(said);
    expect(commands(stub)).not.toContain("up");
    expect(stub.boxes()).toEqual([]);
  });

  it("does not start a box when Pylot does not say which credentials the recipe is given", async () => {
    stub.plan({ secretsFail: "Expected binding readiness from a matching Cloudflare Worker" });
    const result = await blocked();
    expect(result.reason).toMatch(/pylot did not say which credentials the recipe "browser-box" is given \(Expected binding readiness from a matching Cloudflare Worker\), so it is not known to hold none\. No box was started/);
    expect(commands(stub)).toEqual(["recipes", "recipes"]);
  });

  it("says so when the pylot command is not on this machine, and starts no browser here in its place", async () => {
    const result = await blocked({ command: join(stub.dir, "no-such-pylot") });
    expect(result.outcome).toBe("blocked");
    expect(result.reason).toMatch(/drives the .*no-such-pylot command, and it was not found on this machine\. Nothing else was tried/);
    expect(stub.calls()).toEqual([]);
  });

  it("says so when navvi is not built, before Pylot is asked for anything", async () => {
    rmSync(join(stub.dir, "package/dist/src/mcp/pylot-guest.js"));
    const result = await blocked();
    expect(result.reason).toMatch(/puts the built navvi in the box, and dist\/src\/mcp\/pylot-guest\.js is missing/);
    expect(stub.calls()).toEqual([]);
  });

  it("stops the box when navvi cannot be installed in it, and the receipt is Pylot's record of that stop", async () => {
    stub.plan({ installExit: 1, installSays: "npm error network request to the registry failed" });
    const result = await blocked();
    expect(result.outcome).toBe("blocked");
    expect(result.reason).toMatch(/navvi could not be installed in the box \(exit code 1\): npm error network request to the registry failed/);
    const [box] = stub.boxes();
    expect(box).toMatchObject({ state: "terminated", endReason: "operator_stop" });
    expect(result.receipt).toMatchObject({ provider: "pylot", account: ACCOUNT, session: box!.id, endedBy: "navvi", closedAt: box!.stoppedAt, browser: "ended" });
    // The navvi in the box was never started, and nothing was forwarded.
    expect(commands(stub)).not.toContain("forward");
  });
});

// ------------------------------------------------------ ready

describe("ready", () => {
  it("is the navvi in the box answering a tool listing, not the box being up", async () => {
    // Pylot calls this box ready from the moment it exists, and its navvi is up; it answers its tool listing a second and a half later.
    stub.plan({ listsAfterMs: 1_500 });
    const asked = request();
    const session = await provider(stub).launch(asked);
    expect(stub.box(session.id).state).toBe("ready");
    let ready = false;
    const waiting = session.ready().then(() => (ready = true));
    // Wait until the listing has been asked for, and half a second more.
    for (const until = Date.now() + 15_000; Date.now() < until && !stub.asked(session.id).includes("tools/list"); ) await new Promise((tick) => setTimeout(tick, 50));
    const listed = Date.now();
    await new Promise((tick) => setTimeout(tick, 500));
    // The box has been "ready" all along, its navvi has answered `initialize`, and the listing has not come back: the session is not ready.
    expect(stub.asked(session.id)).toEqual(["initialize", "notifications/initialized", "tools/list"]);
    expect(ready).toBe(false);
    expect(asked.lines.join("\n")).not.toContain("is ready");
    await waiting;
    expect(Date.now() - listed).toBeGreaterThanOrEqual(1_300);
    expect(stub.asked(session.id).slice(-3)).toEqual(["initialize", "notifications/initialized", "tools/list"]);
    expect(asked.lines.join("\n")).toMatch(new RegExp(`pylot: box ${session.id} is ready, \\d+ s after it was asked for; its lease ends at ${stub.box(session.id).expiresAt.replace(".", "\\.")}`));
    await session.close({ by: "navvi", reason: "the test was done" });
  });

  it("fails, and stops the box, when the navvi in the box never answers", async () => {
    stub.plan({ guest: "silent" });
    const named = provider(stub, { waits: { readyMs: 2_000 } });
    const relay = new Relay({ start: () => named.launch(request()) });
    const result = await relay.navigate({ operation: "read", url: "https://example.com/" });
    expect(result.outcome).toBe("blocked");
    expect(result.reason).toMatch(/the navvi in the box did not answer a tool listing within 2 s of being started \(the box answered 503\); Pylot says its command is running/);
    const [box] = stub.boxes();
    expect(box).toMatchObject({ state: "terminated", endReason: "operator_stop" });
    expect(result.receipt).toMatchObject({ session: box!.id, endedBy: "navvi", browser: "ended" });
  });

  it("fails when the navvi in the box lists other tools than this server", async () => {
    stub.plan({ tools: ["navigate", "evaluate"] });
    const session = await provider(stub).launch(request());
    await expect(session.ready()).rejects.toThrow(/the navvi in the box lists navigate, evaluate, and this server has navigate alone/);
    await session.close({ by: "navvi", reason: "the test was done" });
  });
});

// ------------------------------------------------------ the relay

describe("a read through the box", () => {
  it("hands the navvi in the box the same grant and browser, and returns its answer unchanged", async () => {
    const named = provider(stub);
    const relay = new Relay({ start: () => named.launch(request({ browser: "camoufox" })) });
    const result = await relay.navigate({ operation: "read", url: "https://example.com/page" });
    const [box] = stub.boxes();
    const prefix = `/tmp/navvi-${box!.id.slice(0, 8)}`;
    expect(result).toEqual({
      outcome: "complete",
      source: "https://example.com/page",
      status: 200,
      title: "Read in the box",
      text: JSON.stringify([`${prefix}/dist/bin/cli.js`, "mcp", "--provider", "local-process", "--browser", "camoufox", "--allow-origin", "https://example.com", "--allow-origin", "http://127.0.0.1:4101", "--allow-private-host", "127.0.0.1"]),
      links: [],
      browser: "chromium",
      driver: "agent-browser",
    });
    // What the box's navvi refuses is its answer too: the grant is held there.
    expect(await relay.navigate({ operation: "read", url: "https://example.com/outside" })).toEqual({ outcome: "denied", source: "https://example.com/outside", reason: "https://example.com is not a granted origin" });
    // The package was copied in, installed with the pinned browser's download, and the navvi started for the lease.
    const calls = stub.calls();
    expect(commands(stub)).toEqual(["recipes", "recipes", "up", "status", "push", "submit-exec", "wait", "push", "submit-exec", "forward"]);
    expect(calls[1]).toEqual(["recipes", "--secrets", "browser-box"]);
    expect([calls[4]![0], calls[4]![1], calls[4]![3]]).toEqual(["push", box!.id, prefix]);
    expect(calls[5]!.slice(4)).toEqual(["sh", "-c", `cd ${prefix} && NAVVI_SKIP_BROWSER_DOWNLOAD=1 npm install --omit=dev --no-audit --no-fund && echo download camoufox`]);
    expect(calls[8]!.slice(4)).toEqual(["node", `${prefix}/dist/src/mcp/pylot-guest.js`, `${prefix}.json`]);
    expect(calls[9]).toEqual(["forward", box!.id, "3000"]);
    await relay.close({ by: "navvi", reason: "the test was done" });
  });

  it("never sends the session's secret: it is in no command line and in no file Pylot carries", async () => {
    const named = provider(stub);
    const session = await named.launch(request());
    await session.ready();
    // The made-up navvi derived its secret as the guest does, answers to nothing else, and it answered.
    const secret = stub.bearer(session.id);
    expect(secret.length).toBeGreaterThanOrEqual(43);
    expect(stub.asked(session.id)).toEqual(["initialize", "notifications/initialized", "tools/list"]);
    // Pylot's push passes a file's contents through command lines in the box: what was pushed is as visible as an argument.
    const [settings] = stub.pushed();
    expect(Object.keys(JSON.parse(settings!.contents) as object).sort()).toEqual(["argv", "key", "port"]);
    expect(stub.pushed()).toHaveLength(1);
    for (const seen of [readFileSync(join(stub.dir, "calls.jsonl"), "utf8"), settings!.contents]) expect(seen).not.toContain(secret);
    expect(settings!.contents).not.toMatch(/secret|Bearer/i);
    // The settings file was removed here once it was copied in.
    const staged = stub.calls().find((call) => call[0] === "push" && call[2]!.endsWith("guest.json"))![2]!;
    expect(existsSync(staged)).toBe(false);
    await session.close({ by: "navvi", reason: "the test was done" });
    // And the copy of the package went with the session.
    expect(existsSync(resolve(staged, ".."))).toBe(false);
  });

  it("names links with its own count, so a ref from a box that is gone is not a link of the next one", async () => {
    const named = provider(stub);
    const relay = new Relay({ start: () => named.launch(request()) });
    // Refused before a box is asked for, as on this machine.
    expect(await relay.navigate({ operation: "follow", ref: "p1-l1" })).toEqual({ outcome: "denied", source: "about:blank", reason: '"p1-l1" is not a link of the page last read; read the page again and use a ref from that result' });
    expect(await relay.navigate({ operation: "read" })).toEqual({ outcome: "denied", source: "about:blank", reason: "read needs a url" });
    expect(stub.calls()).toEqual([]);

    const first = await relay.navigate({ operation: "read", url: "https://example.com/links" });
    const [one] = stub.boxes();
    expect(first.links).toEqual([{ ref: "p1-l1", text: "Onward", url: `https://example.com/from-box-${one!.id}`, granted: true }]);
    await relay.navigate({ operation: "close" });

    // A new box counts its pages from one again. Its first page is this server's second.
    const second = await relay.navigate({ operation: "read", url: "https://example.com/links" });
    const two = stub.boxes().find((box) => box.id !== one!.id)!;
    expect(second.links).toEqual([{ ref: "p2-l1", text: "Onward", url: `https://example.com/from-box-${two.id}`, granted: true }]);
    // The old name is refused here; the new box, which calls its own link p1-l1, is not asked to follow it.
    const asked = stub.asked(two.id).length;
    expect(await relay.navigate({ operation: "follow", ref: "p1-l1" })).toMatchObject({ outcome: "denied", reason: expect.stringContaining('"p1-l1" is not a link of the page last read') });
    expect(stub.asked(two.id)).toHaveLength(asked);
    // The new name is followed, on the box that gave it.
    expect(await relay.navigate({ operation: "follow", ref: "p2-l1" })).toMatchObject({ outcome: "complete", source: `https://example.com/from-box-${two.id}` });
    await relay.close({ by: "navvi", reason: "the test was done" });
  });
});

// ------------------------------------------------------ the lease

describe("the lease", () => {
  it("is what the session reports as its expiry, from Pylot's record of the box", async () => {
    stub.plan({ leaseSeconds: 1_500 });
    const session = await provider(stub).launch(request());
    expect(session.expiry).toEqual({ idleMs: null, leaseMs: 1_500_000 });
    await session.close({ by: "navvi", reason: "the test was done" });
  });

  it("ends the session when it runs out: the read is blocked, the receipt is Pylot's record, and the next read starts a new box", async () => {
    let skew = 0;
    const named = provider(stub, { now: () => Date.now() + skew });
    const relay = new Relay({ start: () => named.launch(request()) });
    expect((await relay.navigate({ operation: "read", url: "https://example.com/" })).outcome).toBe("complete");
    const [first] = stub.boxes();
    // Forty minutes later. Pylot has stopped the box at the end of its lease, and recorded it.
    skew = 2_400_000;
    stub.rewrite(first!.id, { state: "terminated", stoppedAt: first!.expiresAt, endReason: "lease_expired" });
    const late = await relay.navigate({ operation: "read", url: "https://example.com/" });
    expect(late.outcome).toBe("blocked");
    expect(late.reason).toBe(`the box's lease ended at ${first!.expiresAt}`);
    const receipt: CloseReceipt = { provider: "pylot", account: ACCOUNT, session: first!.id, endedBy: "provider", reason: `the box had ended before this close: Pylot recorded lease_expired at ${first!.expiresAt} (the box's lease ended at ${first!.expiresAt})`, closedAt: first!.expiresAt, browser: "ended" };
    expect(late.receipt).toEqual(receipt);
    // navvi did not stop a box Pylot had already stopped, and did not call the read through.
    expect(commands(stub).filter((command) => command === "down")).toEqual([]);
    expect(stub.asked(first!.id).filter((method) => method === "tools/call")).toHaveLength(1);

    skew = 0;
    expect((await relay.navigate({ operation: "read", url: "https://example.com/" })).outcome).toBe("complete");
    expect(stub.boxes().map((box) => box.id).filter((id) => id !== first!.id)).toHaveLength(1);
    await relay.close({ by: "navvi", reason: "the test was done" });
  });
});

// ------------------------------------------------------ a box that is gone

describe("a box that is gone in the middle of a session", () => {
  const open = async (): Promise<{ relay: Relay; id: string }> => {
    const named = provider(stub);
    const relay = new Relay({ start: () => named.launch(request()) });
    expect((await relay.navigate({ operation: "read", url: "https://example.com/" })).outcome).toBe("complete");
    return { relay, id: stub.boxes()[0]!.id };
  };
  const endNavvi = (id: string): void => {
    process.kill(-Number(readFileSync(join(stub.dir, `guest-${id}.pid`), "utf8")), "SIGKILL");
  };

  it("ends the session with what Pylot recorded, and the next read starts a new box", async () => {
    const { relay, id } = await open();
    // The container exits: its navvi is gone, and Pylot records why.
    endNavvi(id);
    stub.rewrite(id, { state: "terminated", stoppedAt: "2027-01-02T07:00:00.000Z", endReason: "container_exited" });
    const result = await relay.navigate({ operation: "read", url: "https://example.com/" });
    expect(result.outcome).toBe("blocked");
    expect(result.reason).toMatch(/^the navvi in the box did not answer: /);
    expect(result.receipt).toEqual({ provider: "pylot", account: ACCOUNT, session: id, endedBy: "provider", reason: expect.stringMatching(/^the box had ended before this close: Pylot recorded container_exited at 2027-01-02T07:00:00\.000Z \(the navvi in the box did not answer: /), closedAt: "2027-01-02T07:00:00.000Z", browser: "ended" });
    expect(commands(stub)).not.toContain("down");

    expect((await relay.navigate({ operation: "read", url: "https://example.com/" })).outcome).toBe("complete");
    expect(stub.boxes()).toHaveLength(2);
    await relay.close({ by: "navvi", reason: "the test was done" });
  });

  it("does not say the browser ended when Pylot has no record of the box any more", async () => {
    const { relay, id } = await open();
    endNavvi(id);
    rmSync(join(stub.dir, "boxes", `${id}.json`));
    const result = await relay.navigate({ operation: "read", url: "https://example.com/" });
    expect(result.outcome).toBe("blocked");
    expect(result.receipt).toMatchObject({ session: id, endedBy: "navvi", browser: "unknown" });
    expect(result.receipt!.reason).toMatch(/pylot did not confirm that the box stopped \(No Cloudflare devbox matches that ID\)\. Its lease ends at /);
  });

  it("stops the box when only the way into it is lost, and says navvi ended it", async () => {
    const { relay, id } = await open();
    process.kill(Number(readFileSync(join(stub.dir, `forward-${id}.pid`), "utf8")), "SIGKILL");
    const result = await relay.navigate({ operation: "read", url: "https://example.com/" });
    expect(result.outcome).toBe("blocked");
    const box = stub.box(id);
    expect(box).toMatchObject({ state: "terminated", endReason: "operator_stop" });
    expect(result.receipt).toEqual({ provider: "pylot", account: ACCOUNT, session: id, endedBy: "navvi", reason: expect.stringMatching(new RegExp(`^the navvi in the box did not answer: .*; Pylot recorded operator_stop at ${box.stoppedAt!.replace(".", "\\.")}$`)), closedAt: box.stoppedAt, browser: "ended" });
  });
});

// ------------------------------------------------------ close

describe("close", () => {
  it("stops the box and answers with a receipt built from Pylot's record of the stop", async () => {
    const named = provider(stub);
    const relay = new Relay({ start: () => named.launch(request()) });
    await relay.navigate({ operation: "read", url: "https://example.com/" });
    const closed = await relay.navigate({ operation: "close" });
    const [box] = stub.boxes();
    expect(box).toMatchObject({ state: "terminated", endReason: "operator_stop" });
    expect(closed).toEqual({
      outcome: "complete",
      source: "https://example.com/",
      receipt: { provider: "pylot", account: ACCOUNT, session: box!.id, endedBy: "caller", reason: `the caller asked to close; Pylot recorded operator_stop at ${box!.stoppedAt}`, closedAt: box!.stoppedAt, browser: "ended" },
    });
    // The record was read before the stop and after it, and the stop was asked for once.
    expect(commands(stub).slice(-3)).toEqual(["status", "down", "status"]);
    // With no session open there is nothing to end, no receipt, and Pylot is not asked.
    const before = stub.calls().length;
    expect(await relay.navigate({ operation: "close" })).toEqual({ outcome: "complete", source: "about:blank" });
    expect(stub.calls()).toHaveLength(before);
  });

  it("ends a session once: a second close answers with the first receipt", async () => {
    const session = await provider(stub).launch(request());
    const first = await session.close({ by: "caller", reason: "the caller asked to close" });
    expect(await session.close({ by: "navvi", reason: "the server stopped" })).toBe(first);
    expect(commands(stub).filter((command) => command === "down")).toHaveLength(1);
  });

  it("does not say the box stopped when Pylot did not confirm it", async () => {
    const session = await provider(stub).launch(request());
    stub.plan({ downFails: "Cloudflare did not confirm shutdown of this devbox" });
    const receipt = await session.close({ by: "caller", reason: "the caller asked to close" });
    expect(stub.box(session.id).state).toBe("ready");
    expect(receipt).toMatchObject({ endedBy: "caller", browser: "unknown" });
    expect(receipt.reason).toBe(`the caller asked to close; pylot did not confirm that the box stopped (Cloudflare did not confirm shutdown of this devbox). Its lease ends at ${stub.box(session.id).expiresAt}; closedAt is when navvi last looked. Stop it with: ${stub.command} devbox --provider cloudflare down ${session.id}`);
  });

  it("does not say the box stopped when the stop was accepted and the box is still stopping", async () => {
    const session = await provider(stub).launch(request());
    stub.plan({ downLeaves: "terminating" });
    const receipt = await session.close({ by: "caller", reason: "the caller asked to close" });
    expect(receipt).toMatchObject({ endedBy: "caller", browser: "unknown" });
    expect(receipt.reason).toContain("pylot did not confirm that the box stopped (its state is terminating)");
  });

  it("says what Pylot's record of the stop leaves out, and gives its own time as its own", async () => {
    const session = await provider(stub).launch(request());
    stub.plan({ downOmits: ["stoppedAt", "endReason"] });
    const from = Date.now();
    const receipt = await session.close({ by: "caller", reason: "the caller asked to close" });
    // Pylot accepted this stop and records the box as terminated, with no reason and no time.
    expect(receipt).toMatchObject({ endedBy: "caller", browser: "ended", reason: "the caller asked to close; Pylot says the box is terminated and recorded neither a reason nor a time; closedAt is when navvi read that" });
    expect(Date.parse(receipt.closedAt)).toBeGreaterThanOrEqual(from);
  });

  it("does not take the stop for its own when Pylot recorded no reason and did not accept the stop", async () => {
    const session = await provider(stub).launch(request());
    stub.plan({ downOmits: ["endReason"], downFailsAfterStop: "The connection to the Worker failed (ECONNRESET)" });
    const receipt = await session.close({ by: "caller", reason: "the caller asked to close" });
    const box = stub.box(session.id);
    expect(receipt).toEqual({ provider: "pylot", account: ACCOUNT, session: session.id, endedBy: "provider", reason: `the caller asked to close; Pylot recorded the stop at ${box.stoppedAt} and no reason for it`, closedAt: box.stoppedAt, browser: "ended" });
  });

  it("answers with a receipt, not a failure, when Pylot cannot be run any more", async () => {
    const session = await provider(stub).launch(request());
    rmSync(stub.command);
    const receipt = await session.close({ by: "navvi", reason: "the server stopped" });
    expect(receipt).toMatchObject({ provider: "pylot", session: session.id, endedBy: "navvi", browser: "unknown" });
    expect(receipt.reason).toMatch(/pylot did not confirm that the box stopped \(--provider pylot drives the .* command, and it was not found on this machine\. Nothing else was tried\)\. Its lease ends at .*Stop it with: /);
  });

  it("says the lease ended the box when the lease, not the close, is what Pylot recorded", async () => {
    const session = await provider(stub).launch(request());
    stub.rewrite(session.id, { state: "terminating" });
    setTimeout(() => stub.rewrite(session.id, { state: "terminated", stoppedAt: "2027-01-02T07:40:03.000Z", endReason: "lease_expired" }), 700);
    const receipt = await session.close({ by: "caller", reason: "the caller asked to close" });
    expect(receipt).toEqual({ provider: "pylot", account: ACCOUNT, session: session.id, endedBy: "provider", reason: "the box had ended before this close: Pylot recorded lease_expired at 2027-01-02T07:40:03.000Z (the caller asked to close)", closedAt: "2027-01-02T07:40:03.000Z", browser: "ended" });
  });

  it("does not say the box ended while Pylot is still stopping it", async () => {
    const session = await provider(stub, { waits: { settleMs: 1_200 } }).launch(request());
    // The lease is over and Pylot has not recorded the stop within the wait.
    stub.rewrite(session.id, { state: "terminating" });
    const receipt = await session.close({ by: "caller", reason: "the caller asked to close" });
    expect(receipt).toMatchObject({ endedBy: "provider", browser: "unknown" });
    expect(receipt.reason).toMatch(new RegExp(`^the caller asked to close; pylot did not confirm that the box stopped \\(Pylot was already stopping it, and had not recorded the stop \\d+ s later\\)\\. Its lease ends at ${stub.box(session.id).expiresAt.replace(".", "\\.")}; closedAt is when navvi last looked\\. Stop it with: `));
    expect(receipt.reason).not.toContain("had ended");
    expect(commands(stub)).not.toContain("down");
  });
});

// ------------------------------------------------------ the server stopping

describe("the server stopping while a box is starting", () => {
  const read = { operation: "read", url: "https://example.com/" } as const;

  it("waits for the box Pylot is still being asked for, stops it, and asks for no other", async () => {
    // `up` takes a second and a half; the server stops half a second in, before Pylot has answered with a box.
    stub.plan({ upTakesMs: 1_500 });
    const asked = request();
    const named = provider(stub);
    const relay = new Relay({ start: () => named.launch(asked) });
    const reading = relay.navigate(read);
    await new Promise((tick) => setTimeout(tick, 500));
    expect(stub.boxes()).toEqual([]);
    const receipt = await relay.stop({ by: "navvi", reason: "the server stopped" });
    const [box] = stub.boxes();
    expect(box).toMatchObject({ state: "terminated", endReason: "operator_stop" });
    expect(receipt).toEqual({ provider: "pylot", account: ACCOUNT, session: box!.id, endedBy: "navvi", reason: `the server stopped; Pylot recorded operator_stop at ${box!.stoppedAt}`, closedAt: box!.stoppedAt, browser: "ended" });
    // The read that was waiting is answered with the same receipt, and nothing of the start ran after the stop.
    const result = await reading;
    expect(result).toMatchObject({ outcome: "blocked", reason: "the session was closed while its box was starting", receipt });
    const after = stub.calls().length;
    expect(await relay.navigate(read)).toEqual({ outcome: "blocked", source: "https://example.com/", reason: "the server is stopping, and no machine was asked for" });
    await new Promise((tick) => setTimeout(tick, 1_500));
    expect(stub.calls()).toHaveLength(after);
    expect(stub.boxes()).toHaveLength(1);
    expect(asked.lines.join("\n")).not.toContain("is ready");
  });

  it("does not call the box ready when the stop comes while its tool listing is on its way", async () => {
    stub.plan({ listsAfterMs: 2_000 });
    const asked = request();
    const named = provider(stub);
    const relay = new Relay({ start: () => named.launch(asked) });
    const reading = relay.navigate(read);
    // Wait until the listing has been asked for, then stop.
    for (const until = Date.now() + 15_000; Date.now() < until; await new Promise((tick) => setTimeout(tick, 50))) {
      const [box] = stub.boxes();
      if (box !== undefined && stub.asked(box.id).includes("tools/list")) break;
    }
    const receipt = await relay.stop({ by: "navvi", reason: "the server stopped" });
    expect(receipt).toMatchObject({ endedBy: "navvi", browser: "ended" });
    expect(await reading).toMatchObject({ outcome: "blocked", receipt });
    await new Promise((tick) => setTimeout(tick, 2_200));
    expect(asked.lines.join("\n")).not.toContain("is ready");
    expect(stub.boxes().map((box) => box.state)).toEqual(["terminated"]);
    // The copy of the package is gone with the session.
    const staged = stub.calls().find((call) => call[0] === "push")![2]!;
    expect(existsSync(resolve(staged, ".."))).toBe(false);
  });
});

// ------------------------------------------------------ capabilities

describe("the capability probe on a provider that hosts navvi", () => {
  it("reports pylot as the stand-in makes it: no reconnect operation, and nothing kept between boxes", async () => {
    expect(await probeHosted(provider(stub), { browser: "chromium", account: ACCOUNT })).toEqual({ reconnect: "unsupported", persistence: "no" });
    // Two boxes, each started with the probe page's origin as its whole grant, and both stopped.
    const boxes = stub.boxes();
    expect(boxes.map((box) => box.state)).toEqual(["terminated", "terminated"]);
    for (const box of boxes) {
      expect(stub.argv(box.id).slice(1)).toEqual(["mcp", "--provider", "local-process", "--browser", "chromium", "--allow-origin", new URL(PROBE_URL).origin]);
      expect(stub.asked(box.id).filter((method) => method === "tools/call").length).toBeGreaterThan(0);
    }
  });

  it("does not answer over a box that was not confirmed stopped", async () => {
    stub.plan({ downFails: "Cloudflare did not confirm shutdown of this devbox" });
    await expect(probeHosted(provider(stub), { browser: "chromium", account: ACCOUNT })).rejects.toThrow(/pylot: a machine the probe started was not confirmed ended \(.*Stop it with: /);
  });

  it("reports yes for a provider whose boxes keep what a session stored", async () => {
    stub.plan({ keepsCookies: true });
    expect(await probeHosted(provider(stub), { browser: "chromium", account: ACCOUNT })).toEqual({ reconnect: "unsupported", persistence: "yes" });
  });

  it("does not answer when it could not look, and leaves no box running", async () => {
    stub.plan({ guest: "silent" });
    await expect(probeHosted(provider(stub, { waits: { readyMs: 1_500 } }), { browser: "chromium", account: ACCOUNT })).rejects.toThrow(/did not answer a tool listing/);
    expect(stub.boxes().map((box) => box.state)).toEqual(["terminated"]);
  });
});

// ------------------------------------------------------ the part that runs in the box

describe("the relay in the box", () => {
  /** A made-up `navvi mcp`: answers each request with its method, and says one thing nobody asked for. */
  const ECHO = `
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: {} }) + "\\n");
    let seen = 0;
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const message = JSON.parse(line);
      seen += 1;
      if (message.method === "exit") process.exit(3);
      if (message.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { method: message.method, argv: process.argv.slice(1), seen } }) + "\\n");
    });
    process.stdin.on("end", () => process.exit(0));`;
  const post = (port: number, body: unknown, headers: Record<string, string>, path = "/rpc"): Promise<{ status: number; body: unknown }> =>
    new Promise((done, failed) => {
      const req = http.request({ host: "127.0.0.1", port, path, method: "POST", headers }, (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => done({ status: res.statusCode ?? 0, body: JSON.parse(text || "null") }));
      });
      req.on("error", failed);
      req.end(typeof body === "string" ? body : JSON.stringify(body));
    });

  /** A guest, and the secret this side derives for it, as the provider does. */
  const open = async (argv: string[]): Promise<{ guest: Guest; auth: Record<string, string> }> => {
    const keys = sessionKeys();
    const guest = await startGuest({ port: 0, key: keys.shown, argv });
    return { guest, auth: { authorization: `Bearer ${sessionSecret(keys.privateKey, guest.key)}` } };
  };

  it("puts the stdio of navvi mcp behind one port, and answers only to the session's secret", async () => {
    const { guest, auth } = await open(["-e", ECHO, "mcp", "--provider", "local-process"]);
    try {
      expect(await post(guest.port, { jsonrpc: "2.0", id: 7, method: "tools/list" }, auth)).toEqual({ status: 200, body: { jsonrpc: "2.0", id: 7, result: { method: "tools/list", argv: ["mcp", "--provider", "local-process"], seen: 1 } } });
      // A notification has no answer.
      expect(await post(guest.port, { jsonrpc: "2.0", method: "notifications/initialized" }, auth)).toEqual({ status: 202, body: {} });
      // Without the secret, with another one, with the public key in its place, or at another path, the answer is the same.
      for (const [headers, path] of [[{}, "/rpc"], [{ authorization: "Bearer other" }, "/rpc"], [{ authorization: `Bearer ${guest.key}` }, "/rpc"], [auth, "/"]] as Array<[Record<string, string>, string]>) {
        expect(await post(guest.port, { jsonrpc: "2.0", id: 8, method: "tools/call" }, headers, path)).toEqual({ status: 404, body: { error: "not found" } });
      }
      expect((await post(guest.port, "not json", auth)).status).toBe(400);
      expect((await post(guest.port, [1, 2], auth)).status).toBe(400);
      // A message over 1 MiB is not passed on.
      expect(await post(guest.port, { jsonrpc: "2.0", id: 9, method: "tools/call", params: { filler: "x".repeat(1_100_000) } }, auth)).toEqual({ status: 413, body: { error: "the message is larger than 1 MiB" } });
      // None of what was refused reached navvi: it has seen the first request, the notification, and now this one.
      expect(await post(guest.port, { jsonrpc: "2.0", id: 10, method: "tools/list" }, auth)).toMatchObject({ status: 200, body: { result: { seen: 3 } } });
    } finally {
      await guest.close();
    }
    expect(await guest.ended).toBe(0);
  });

  it("gives each session a secret of its own, which the public keys alone do not give", async () => {
    const keys = sessionKeys();
    const guest = await startGuest({ port: 0, key: keys.shown, argv: ["-e", ECHO] });
    try {
      const shown = await new Promise<string>((done, failed) => void http.get({ host: "127.0.0.1", port: guest.port, path: "/key" }, (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => done((JSON.parse(text) as { key: string }).key));
      }).on("error", failed));
      expect(shown).toBe(guest.key);
      // Someone who saw both public halves and has a private half of their own derives another secret, and is refused.
      const other = sessionKeys();
      expect(sessionSecret(other.privateKey, shown)).not.toBe(sessionSecret(keys.privateKey, shown));
      expect((await post(guest.port, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { authorization: `Bearer ${sessionSecret(other.privateKey, shown)}` })).status).toBe(404);
      expect((await post(guest.port, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { authorization: `Bearer ${sessionSecret(keys.privateKey, shown)}` })).status).toBe(200);
    } finally {
      await guest.close();
    }
  });

  it("says so when navvi mcp has ended, instead of waiting", async () => {
    const { guest, auth } = await open(["-e", ECHO]);
    try {
      // The request that ends it gets no answer from it.
      expect(await post(guest.port, { jsonrpc: "2.0", id: 1, method: "exit" }, auth)).toEqual({ status: 502, body: { error: "navvi mcp ended with exit code 3 before it answered" } });
      expect(await guest.ended).toBe(3);
      expect(await post(guest.port, { jsonrpc: "2.0", id: 2, method: "tools/list" }, auth)).toEqual({ status: 502, body: { error: "navvi mcp has ended with exit code 3" } });
    } finally {
      await guest.close();
    }
  });
});

// ------------------------------------------------------ the command, and no fallback

/** `navvi mcp` with `pylot` on the stand-in, as its own process with a real MCP client on its stdio (`tests/pylot-test-server.ts`). */
async function connectPylot(dir: Stub, spec: { origins: string[]; browser?: string }): Promise<{ client: Client; stderr: () => string }> {
  let stderr = "";
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", resolve(REPO, "tests/pylot-test-server.ts")],
    cwd: REPO,
    env: { ...(process.env as Record<string, string>), NAVVI_TEST_PYLOT: dir.command, NAVVI_TEST_PACKAGE: join(dir.dir, "package"), NAVVI_TEST_ORIGINS: JSON.stringify(spec.origins), NAVVI_TEST_BROWSER: spec.browser ?? "chromium", NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost", AGENT_BROWSER_PROXY_BYPASS: "127.0.0.1,localhost" },
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk) => (stderr += chunk));
  const client = new Client({ name: "navvi-test", version: "0" });
  await client.connect(transport);
  return { client, stderr: () => stderr };
}

describe("the server, when Pylot starts no box", () => {
  it("answers the read with a failure, and does not go to the browser on this machine", async () => {
    stub.plan({ upFails: "concurrent devbox limit reached" });
    // The test server also has a `local-process` that says so on stderr when it is asked for a browser.
    const { client, stderr } = await connectPylot(stub, { origins: ["https://example.com"] });
    try {
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["navigate"]);
      const result = await client.callTool({ name: "navigate", arguments: { operation: "read", url: "https://example.com/" } });
      expect(result.structuredContent).toEqual({ outcome: "blocked", source: "https://example.com/", reason: expect.stringMatching(/^pylot did not start a box on cloudflare\/browser-box: concurrent devbox limit reached\. Pylot has no box under the id it had chosen \([0-9a-f-]{36}\): no box was started\. No other provider, route or recipe was tried$/) });
      // Asked again, it asks Pylot again, and still nothing else.
      expect((await client.callTool({ name: "navigate", arguments: { operation: "read", url: "https://example.com/" } })).structuredContent).toMatchObject({ outcome: "blocked" });
      expect(commands(stub)).toEqual(["recipes", "recipes", "up", "status", "recipes", "recipes", "up", "status"]);
      expect(stderr()).toContain("navvi mcp: chromium beside navvi on pylot:cloudflare/browser-box, granted https://example.com");
      expect(stderr()).not.toContain(FALLBACK_SEEN);
    } finally {
      await client.close();
    }
  });
});

describe("the server, with a client that gives up before the box is ready", () => {
  it("lets the client's call time out, goes on starting the one box, and answers the next read from it", async () => {
    // A box takes minutes to be ready for its first read, and an MCP client waits 60 s for a tool call unless it is told otherwise.
    // Here the box takes three seconds and the client is told to wait one.
    stub.plan({ listsAfterMs: 3_000 });
    const { client, stderr } = await connectPylot(stub, { origins: ["https://example.com"] });
    try {
      const read = { name: "navigate", arguments: { operation: "read", url: "https://example.com/" } };
      await expect(client.callTool(read, undefined, { timeout: 1_000 })).rejects.toThrow(/timed out/i);
      // The same call with time enough is answered by the box the first one asked for.
      const result = await client.callTool(read, undefined, { timeout: 30_000 });
      expect(result.structuredContent).toMatchObject({ outcome: "complete", source: "https://example.com/" });
      expect(commands(stub).filter((command) => command === "up")).toHaveLength(1);
      expect(stderr()).toMatch(/navvi mcp: pylot: box [0-9a-f-]{36} is ready/);
    } finally {
      await client.close();
    }
    // The server's stop ended the box, though no caller closed it.
    for (const until = Date.now() + 10_000; Date.now() < until && stub.boxes()[0]?.state !== "terminated"; ) await new Promise((tick) => setTimeout(tick, 100));
    expect(stub.boxes().map((box) => box.state)).toEqual(["terminated"]);
  });
});

// ------------------------------------------------------ through an MCP client and a real browser

/**
 * The whole path with a real MCP client: `navvi mcp --provider pylot:...` as
 * its own process, the stand-in `pylot` on its PATH, and the stand-in's box
 * running this repository's own relay and `navvi mcp` with a real browser.
 * A second server stands for an origin that was not granted and must receive
 * no request. Needs the browser `NAVVI_BROWSER` names, like `mcp.test.ts`.
 */
describe.runIf(process.env.NAVVI_PYLOT_BROWSER === "1")("through an MCP client, with the box's navvi run on this machine", () => {
  let site: Site;
  let outsider: Site;
  let client: Client;
  let dir: Stub;
  let stderr: () => string = () => "";
  const browser = defaultBrowser(process.env);

  beforeAll(async () => {
    outsider = await listen((_req, res) => void res.writeHead(200, { "content-type": "text/html" }).end(html("Outside", "<p>Not granted.</p>")));
    site = await listen((req, res) => {
      const send = (body: string) => void res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(body);
      if (req.url === "/") return send(html("Lighthouse Log", `<h1>Lighthouse Log</h1><p>The lamp was lit at dusk.</p><a href="/keeper">The keeper</a> <a href="${outsider.origin}/elsewhere">Elsewhere</a>`));
      if (req.url === "/keeper") return send(html("The keeper", "<h1>The keeper</h1><p>She counts the ships.</p>"));
      if (req.url === "/borrows") return send(html("Borrows", `<h1>Borrows</h1><p>This page asks another server for a picture.</p><img src="${outsider.origin}/picture.png" alt="">`));
      res.writeHead(404).end();
    });
    dir = makeStub();
    dir.plan({ guest: "real" });
    // The stand-in runs the sources, so the built files the provider checks for are the stand-in package's empty ones.
    const connected = await connectPylot(dir, { origins: [site.origin], browser });
    client = connected.client;
    stderr = connected.stderr;
  }, 120_000);

  afterAll(async () => {
    await client?.close();
    dir?.cleanup();
    await site?.close();
    await outsider?.close();
  });

  const navigate = async (args: Record<string, string>): Promise<NavigateResult> => {
    const result = await client.callTool({ name: "navigate", arguments: args });
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    return result.structuredContent as unknown as NavigateResult;
  };

  it("lists the one tool, before any box is asked for", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(["navigate"]);
    expect(tools[0]!.description).toContain(`Granted origins: ${site.origin}.`);
    expect(dir.calls()).toEqual([]);
  });

  it("reads a made-up page, follows a link, and is held to the grant by the navvi in the box", async () => {
    const page = await navigate({ operation: "read", url: `${site.origin}/` });
    expect(page).toMatchObject({ outcome: "complete", title: "Lighthouse Log", browser });
    expect(page.text).toContain("The lamp was lit at dusk.");
    expect(page.links).toEqual([
      { ref: "p1-l1", text: "The keeper", url: `${site.origin}/keeper`, granted: true },
      { ref: "p1-l2", text: "Elsewhere", url: `${outsider.origin}/elsewhere`, granted: false },
    ]);
    expect(await navigate({ operation: "follow", ref: "p1-l1" })).toMatchObject({ outcome: "complete", title: "The keeper" });
    expect(await navigate({ operation: "read", url: `${outsider.origin}/elsewhere` })).toMatchObject({ outcome: "denied", reason: `${outsider.origin} is not a granted origin` });
    expect(await navigate({ operation: "read", url: `${site.origin}/borrows` })).toMatchObject({ outcome: "partial", refused: [outsider.origin] });
    expect(outsider.seen).toEqual([]);
    expect(stderr()).toMatch(/navvi mcp: pylot: box [0-9a-f-]{36} is ready, \d+ s after it was asked for/);
    expect(stderr()).not.toContain(FALLBACK_SEEN);
  }, 120_000);

  it("closes with Pylot's record of the stop, and the next read starts a new box", async () => {
    // Its own session, whatever the tests before it left.
    expect(await navigate({ operation: "read", url: `${site.origin}/keeper` })).toMatchObject({ outcome: "complete" });
    const before = dir.boxes();
    const box = before.find((entry) => entry.state === "ready");
    const closed = await navigate({ operation: "close" });
    expect(dir.box(box!.id)).toMatchObject({ state: "terminated", endReason: "operator_stop" });
    expect(closed.receipt).toEqual({ provider: "pylot", account: ACCOUNT, session: box!.id, endedBy: "caller", reason: `the caller asked to close; Pylot recorded operator_stop at ${dir.box(box!.id).stoppedAt}`, closedAt: dir.box(box!.id).stoppedAt, browser: "ended" });
    expect(await navigate({ operation: "read", url: `${site.origin}/keeper` })).toMatchObject({ outcome: "complete", title: "The keeper" });
    expect(dir.boxes()).toHaveLength(before.length + 1);
    expect(outsider.seen).toEqual([]);
  }, 120_000);
});
