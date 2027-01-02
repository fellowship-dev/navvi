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
import { probeHosted } from "../src/mcp/probe.js";
import { chooseProvider, isHosted, type CloseReceipt, type HostRequest, type HostedProvider } from "../src/mcp/provider.js";
import { pylot, type PylotOptions } from "../src/mcp/pylot.js";
import { startGuest } from "../src/mcp/pylot-guest.js";
import { Relay } from "../src/mcp/relay.js";
import { cli, html, listen, REPO, type Site } from "./mcp-helpers.js";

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
    const relay = new Relay({ start: () => named.host(request(asked)) });
    return relay.navigate({ operation: "read", url: "https://example.com/" });
  };

  it("returns a failure when Pylot starts no box, and tries nothing else", async () => {
    stub.plan({ upFails: "The Worker did not accept this operator token, or the origin is wrong" });
    const result = await blocked();
    expect(result.outcome).toBe("blocked");
    expect(result.reason).toMatch(/pylot did not start a box on cloudflare\/browser-box: The Worker did not accept this operator token, or the origin is wrong\. No box was started, and nothing else was tried/);
    // Nothing was started, so there is nothing to end and no receipt.
    expect(result.receipt).toBeUndefined();
    expect(commands(stub)).toEqual(["recipes", "up"]);
    expect(stub.boxes()).toEqual([]);
  });

  it("stops the box a failed start left behind, and says so", async () => {
    stub.plan({ upFails: "The connection to the Worker failed (ECONNRESET)", upLeavesBox: true });
    const result = await blocked();
    expect(result.outcome).toBe("blocked");
    const [left] = stub.boxes();
    expect(result.reason).toContain(`The box it had started, ${left!.id}, was stopped, and nothing else was tried`);
    expect(left).toMatchObject({ state: "terminated", endReason: "operator_stop" });
    expect(commands(stub)).toEqual(["recipes", "up", "down"]);
  });

  it.each([
    ["is not on the Worker", "cloudflare/nowhere", /has no recipe "nowhere" \(it has browser-box, plain-box, closed-box\)\. No box was started, and no other provider, route or recipe was tried/],
    ["has no browser", "cloudflare/plain-box", /"plain-box" is not a browser recipe, by Pylot's own list\. No box was started/],
    ["declares no port to forward", "cloudflare/closed-box", /"closed-box" declares no preview port, and that port is the only way into a box\. No box was started/],
  ])("does not start a box for a recipe that %s", async (_what, account, said) => {
    const result = await blocked({}, { account });
    expect(result.outcome).toBe("blocked");
    expect(result.reason).toMatch(said);
    expect(commands(stub)).toEqual(["recipes"]);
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
    // Pylot calls this box ready from the moment it exists; its navvi listens a second and a half later.
    stub.plan({ guestListensAfterMs: 1_500 });
    const asked = request();
    const session = await provider(stub).host(asked);
    expect(stub.box(session.id).state).toBe("ready");
    const started = Date.now();
    let ready = false;
    const waiting = session.ready().then(() => (ready = true));
    await new Promise((tick) => setTimeout(tick, 1_000));
    // The box has been "ready" for a second and nothing has listed its tools: the session is not ready.
    expect(stub.asked(session.id)).not.toContain("tools/list");
    expect(ready).toBe(false);
    await waiting;
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_400);
    expect(stub.asked(session.id)).toEqual(["initialize", "notifications/initialized", "tools/list"]);
    expect(asked.lines.join("\n")).toMatch(new RegExp(`pylot: box ${session.id} is ready, \\d+ s after it was asked for; its lease ends at ${stub.box(session.id).expiresAt.replace(".", "\\.")}`));
    await session.close({ by: "navvi", reason: "the test was done" });
  });

  it("fails, and stops the box, when the navvi in the box never answers", async () => {
    stub.plan({ guest: "silent" });
    const named = provider(stub, { waits: { readyMs: 2_000 } });
    const relay = new Relay({ start: () => named.host(request()) });
    const result = await relay.navigate({ operation: "read", url: "https://example.com/" });
    expect(result.outcome).toBe("blocked");
    expect(result.reason).toMatch(/the navvi in the box did not answer a tool listing within 2 s of being started \(the box answered 503\); Pylot says its command is running/);
    const [box] = stub.boxes();
    expect(box).toMatchObject({ state: "terminated", endReason: "operator_stop" });
    expect(result.receipt).toMatchObject({ session: box!.id, endedBy: "navvi", browser: "ended" });
  });

  it("fails when the navvi in the box lists other tools than this server", async () => {
    stub.plan({ tools: ["navigate", "evaluate"] });
    const session = await provider(stub).host(request());
    await expect(session.ready()).rejects.toThrow(/the navvi in the box lists navigate, evaluate, and this server has navigate alone/);
    await session.close({ by: "navvi", reason: "the test was done" });
  });
});

// ------------------------------------------------------ the relay

describe("a read through the box", () => {
  it("hands the navvi in the box the same grant and browser, and returns its answer unchanged", async () => {
    const named = provider(stub);
    const relay = new Relay({ start: () => named.host(request({ browser: "camoufox" })) });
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
    expect(commands(stub)).toEqual(["recipes", "up", "status", "push", "submit-exec", "wait", "push", "submit-exec", "forward"]);
    expect([calls[3]![0], calls[3]![1], calls[3]![3]]).toEqual(["push", box!.id, prefix]);
    expect(calls[4]!.slice(4)).toEqual(["sh", "-c", `cd ${prefix} && NAVVI_SKIP_BROWSER_DOWNLOAD=1 npm install --omit=dev --no-audit --no-fund && echo download camoufox`]);
    expect(calls[7]!.slice(4)).toEqual(["node", `${prefix}/dist/src/mcp/pylot-guest.js`, `${prefix}.json`]);
    expect(calls[8]).toEqual(["forward", box!.id, "3000"]);
    await relay.close({ by: "navvi", reason: "the test was done" });
  });

  it("keeps the session's secret out of every command line and off this machine's disk", async () => {
    const named = provider(stub);
    const session = await named.host(request());
    await session.ready();
    // The made-up navvi answers only to the secret it was started with, and it answered.
    expect(stub.asked(session.id)).toEqual(["initialize", "notifications/initialized", "tools/list"]);
    const lines = readFileSync(join(stub.dir, "calls.jsonl"), "utf8");
    expect(lines).not.toMatch(/secret|Bearer/i);
    // No argument is long enough to be the secret, but for ids and paths.
    for (const word of stub.calls().flat()) expect(UUID.test(word) || word.length < 40 || word.startsWith("/") || word.startsWith("cd ")).toBe(true);
    // The file that carried it was removed here once it was copied in.
    const staged = stub.calls().find((call) => call[0] === "push" && call[2]!.endsWith("guest.json"))![2]!;
    expect(existsSync(staged)).toBe(false);
    await session.close({ by: "navvi", reason: "the test was done" });
    // And the copy of the package went with the session.
    expect(existsSync(resolve(staged, ".."))).toBe(false);
  });
});

// ------------------------------------------------------ the lease

describe("the lease", () => {
  it("is what the session reports as its expiry, from Pylot's record of the box", async () => {
    stub.plan({ leaseSeconds: 1_500 });
    const session = await provider(stub).host(request());
    expect(session.expiry).toEqual({ idleMs: null, leaseMs: 1_500_000 });
    await session.close({ by: "navvi", reason: "the test was done" });
  });

  it("ends the session when it runs out: the read is blocked, the receipt is Pylot's record, and the next read starts a new box", async () => {
    let skew = 0;
    const named = provider(stub, { now: () => Date.now() + skew });
    const relay = new Relay({ start: () => named.host(request()) });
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
    const relay = new Relay({ start: () => named.host(request()) });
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
    const relay = new Relay({ start: () => named.host(request()) });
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
    const session = await provider(stub).host(request());
    const first = await session.close({ by: "caller", reason: "the caller asked to close" });
    expect(await session.close({ by: "navvi", reason: "the server stopped" })).toBe(first);
    expect(commands(stub).filter((command) => command === "down")).toHaveLength(1);
  });

  it("does not say the box stopped when Pylot did not confirm it", async () => {
    const session = await provider(stub).host(request());
    stub.plan({ downFails: "Cloudflare did not confirm shutdown of this devbox" });
    const receipt = await session.close({ by: "caller", reason: "the caller asked to close" });
    expect(stub.box(session.id).state).toBe("ready");
    expect(receipt).toMatchObject({ endedBy: "caller", browser: "unknown" });
    expect(receipt.reason).toBe(`the caller asked to close; pylot did not confirm that the box stopped (Cloudflare did not confirm shutdown of this devbox). Its lease ends at ${stub.box(session.id).expiresAt}`);
  });

  it("says the lease ended the box when the lease, not the close, is what Pylot recorded", async () => {
    const session = await provider(stub).host(request());
    stub.rewrite(session.id, { state: "terminating" });
    setTimeout(() => stub.rewrite(session.id, { state: "terminated", stoppedAt: "2027-01-02T07:40:03.000Z", endReason: "lease_expired" }), 700);
    const receipt = await session.close({ by: "caller", reason: "the caller asked to close" });
    expect(receipt).toEqual({ provider: "pylot", account: ACCOUNT, session: session.id, endedBy: "provider", reason: "the box had ended before this close: Pylot recorded lease_expired at 2027-01-02T07:40:03.000Z (the caller asked to close)", closedAt: "2027-01-02T07:40:03.000Z", browser: "ended" });
  });

  it("does not say the box ended while Pylot is still stopping it", async () => {
    const session = await provider(stub, { waits: { settleMs: 1_200 } }).host(request());
    // The lease is over and Pylot has not recorded the stop within the wait.
    stub.rewrite(session.id, { state: "terminating" });
    const receipt = await session.close({ by: "caller", reason: "the caller asked to close" });
    expect(receipt).toMatchObject({ endedBy: "provider", reason: "the box had ended before this close: Pylot says the box is terminating and has recorded no stop yet (the caller asked to close)", browser: "unknown" });
    expect(commands(stub)).not.toContain("down");
  });
});

// ------------------------------------------------------ capabilities

describe("the capability probe on a provider that hosts navvi", () => {
  it("reports pylot as the stand-in makes it: no reconnect operation, and nothing kept between boxes", async () => {
    expect(await probeHosted(provider(stub), { browser: "chromium", account: ACCOUNT })).toEqual({ reconnect: "unsupported", persistence: "no" });
    // Two boxes, each started with the probe page's origin as its whole grant, and both stopped.
    const boxes = stub.boxes();
    expect(boxes.map((box) => box.state)).toEqual(["terminated", "terminated"]);
    for (const box of boxes) expect(stub.asked(box.id).filter((method) => method === "tools/call").length).toBeGreaterThan(0);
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
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const message = JSON.parse(line);
      if (message.method === "exit") process.exit(3);
      if (message.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { method: message.method, argv: process.argv.slice(1) } }) + "\\n");
    });
    process.stdin.on("end", () => process.exit(0));`;
  const post = (port: number, body: unknown, headers: Record<string, string> = { authorization: "Bearer s3cret" }, path = "/rpc"): Promise<{ status: number; body: unknown }> =>
    new Promise((done, failed) => {
      const req = http.request({ host: "127.0.0.1", port, path, method: "POST", headers }, (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => done({ status: res.statusCode ?? 0, body: JSON.parse(text || "null") }));
      });
      req.on("error", failed);
      req.end(typeof body === "string" ? body : JSON.stringify(body));
    });

  it("puts the stdio of navvi mcp behind one port, and answers only to the session's secret", async () => {
    const guest = await startGuest({ port: 0, secret: "s3cret", argv: ["-e", ECHO, "mcp", "--provider", "local-process"] });
    try {
      expect(await post(guest.port, { jsonrpc: "2.0", id: 7, method: "tools/list" })).toEqual({ status: 200, body: { jsonrpc: "2.0", id: 7, result: { method: "tools/list", argv: ["mcp", "--provider", "local-process"] } } });
      // A notification has no answer.
      expect(await post(guest.port, { jsonrpc: "2.0", method: "notifications/initialized" })).toEqual({ status: 202, body: {} });
      // Without the secret, with another one, or at another path, the answer is the same and nothing reaches navvi.
      for (const [headers, path] of [[{}, "/rpc"], [{ authorization: "Bearer other" }, "/rpc"], [{ authorization: "Bearer s3cret" }, "/"]] as Array<[Record<string, string>, string]>) {
        expect(await post(guest.port, { jsonrpc: "2.0", id: 8, method: "tools/call" }, headers, path)).toEqual({ status: 404, body: { error: "not found" } });
      }
      expect((await post(guest.port, "not json")).status).toBe(400);
      expect((await post(guest.port, [1, 2])).status).toBe(400);
    } finally {
      await guest.close();
    }
    expect(await guest.ended).toBe(0);
  });

  it("says so when navvi mcp has ended, instead of waiting", async () => {
    const guest = await startGuest({ port: 0, secret: "s3cret", argv: ["-e", ECHO] });
    try {
      // The request that ends it gets no answer from it.
      expect(await post(guest.port, { jsonrpc: "2.0", id: 1, method: "exit" })).toEqual({ status: 502, body: { error: "navvi mcp ended with exit code 3 before it answered" } });
      expect(await guest.ended).toBe(3);
      expect(await post(guest.port, { jsonrpc: "2.0", id: 2, method: "tools/list" })).toEqual({ status: 502, body: { error: "navvi mcp has ended with exit code 3" } });
    } finally {
      await guest.close();
    }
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
  let stderr = "";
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
    // The built files the provider checks for are not needed by the stand-in, which runs the sources; the repository's own package stands in for them.
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", resolve(REPO, "tests/pylot-test-server.ts")],
      cwd: REPO,
      env: { ...(process.env as Record<string, string>), NAVVI_TEST_PYLOT: dir.command, NAVVI_TEST_PACKAGE: join(dir.dir, "package"), NAVVI_TEST_ORIGINS: JSON.stringify([site.origin]), NAVVI_TEST_BROWSER: browser, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost", AGENT_BROWSER_PROXY_BYPASS: "127.0.0.1,localhost" },
      stderr: "pipe",
    });
    transport.stderr?.on("data", (chunk) => (stderr += chunk));
    client = new Client({ name: "navvi-test", version: "0" });
    await client.connect(transport);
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
    expect(stderr).toMatch(/navvi mcp: pylot: box [0-9a-f-]{36} is ready, \d+ s after it was asked for/);
  }, 120_000);

  it("closes with Pylot's record of the stop, and the next read starts a new box", async () => {
    const closed = await navigate({ operation: "close" });
    const [box] = dir.boxes();
    expect(closed.receipt).toEqual({ provider: "pylot", account: ACCOUNT, session: box!.id, endedBy: "caller", reason: `the caller asked to close; Pylot recorded operator_stop at ${box!.stoppedAt}`, closedAt: box!.stoppedAt, browser: "ended" });
    expect(await navigate({ operation: "read", url: `${site.origin}/keeper` })).toMatchObject({ outcome: "complete", title: "The keeper" });
    expect(dir.boxes()).toHaveLength(2);
    expect(outsider.seen).toEqual([]);
  }, 120_000);
});
