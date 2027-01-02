import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
import { parseGrant } from "../src/mcp/grant.js";
import { probeHosted } from "../src/mcp/probe.js";
import { chooseProvider, isHosted, type CloseReceipt, type HostRequest, type HostedProvider } from "../src/mcp/provider.js";
import { plain, pylot, type PylotOptions } from "../src/mcp/pylot.js";
import { proofOf, sessionKeys, sessionSecret, startGuest, type Guest } from "../src/mcp/pylot-guest.js";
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
  /** The secret the made-up navvi of a box derived. */
  secret(id: string): string;
  /** The `authorization` header of every request the made-up navvi of a box received. */
  auths(id: string): string[];
  /** Lets go of what the plan holds: `up` or `listing`. */
  release(name: string): void;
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
  // Each with the source map the build writes beside a compiled file.
  for (const built of ["dist/src/mcp/pylot-guest.js", "dist/bin/cli.js"]) {
    writeFileSync(join(pkg, built), "");
    writeFileSync(join(pkg, `${built}.map`), JSON.stringify({ version: 3, file: built.split("/").pop(), sources: [], mappings: "" }));
  }
  const boxFile = (id: string) => join(dir, "boxes", `${id}.json`);
  const box = (id: string) => JSON.parse(readFileSync(boxFile(id), "utf8")) as StubBox;
  /** Written whole or not at all: the stand-in reads these files while a test runs. */
  let parts = 0;
  const put = (file: string, value: unknown): void => {
    const part = join(dir, `test-${++parts}.part`);
    writeFileSync(part, JSON.stringify(value));
    renameSync(part, file);
  };
  return {
    dir,
    command,
    plan: (plan) => put(join(dir, "plan.json"), plan),
    calls: () =>
      existsSync(join(dir, "calls.jsonl"))
        ? readFileSync(join(dir, "calls.jsonl"), "utf8").trim().split("\n").map((line) => (JSON.parse(line) as string[]).slice(3))
        : [],
    boxes: () => (existsSync(join(dir, "boxes")) ? readdirSync(join(dir, "boxes")).map((file) => box(file.replace(/\.json$/, ""))) : []),
    box,
    rewrite: (id, change) => put(boxFile(id), { ...box(id), ...change }),
    asked: (id) => (existsSync(join(dir, `rpc-${id}.log`)) ? readFileSync(join(dir, `rpc-${id}.log`), "utf8").trim().split("\n") : []),
    argv: (id) => JSON.parse(readFileSync(join(dir, `argv-${id}.json`), "utf8")) as string[],
    secret: (id) => readFileSync(join(dir, `secret-${id}`), "utf8"),
    auths: (id) => (existsSync(join(dir, `auth-${id}.log`)) ? readFileSync(join(dir, `auth-${id}.log`), "utf8").trim().split("\n") : []),
    release: (name) => writeFileSync(join(dir, `release-${name}`), ""),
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

/** The grant of `request()`, as the server parses it for the relay. */
const GRANT = parseGrant(["https://example.com", "http://127.0.0.1:4101"], ["127.0.0.1"]);

/** Waits until `seen` is true, looking every 25 ms; fails after `limitMs`. */
async function until(seen: () => boolean, limitMs = 20_000): Promise<void> {
  for (const end = Date.now() + limitMs; !seen(); await new Promise((tick) => setTimeout(tick, 25))) {
    if (Date.now() > end) throw new Error("what the test waited for did not happen");
  }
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
    const relay = new Relay({ grant: GRANT, start: () => named.launch(request(asked)) });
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

  it("finds and stops the box when the command that started it never answers", async () => {
    // The box exists, and `up` hangs: it is ended after its time, and what it had said still names the box.
    stub.plan({ upHangsAfterStart: true });
    const result = await blocked({ waits: { upMs: 1_500 } });
    const [left] = stub.boxes();
    expect(result.reason).toBe(`pylot did not start a box on cloudflare/browser-box: no answer within 2 s. The box it had started, ${left!.id}, was stopped: Pylot recorded operator_stop at ${left!.stoppedAt}. No other provider, route or recipe was tried`);
    expect(left).toMatchObject({ state: "terminated", endReason: "operator_stop" });
  });

  it("repeats the error Pylot gave, not what it said while it waited", async () => {
    stub.plan({ upSays: ["Waiting for a free slot (3 of 3 in use)"], upFails: "No slot came free in 300 seconds" });
    const result = await blocked();
    expect(result.reason).toMatch(/^pylot did not start a box on cloudflare\/browser-box: No slot came free in 300 seconds\. Pylot has no box under the id/);
  });

  it("takes what could be a credential out of what Pylot said before it is repeated", async () => {
    const token = "pAt_9f8e7d6c5b4a39281706f5e4d3c2b1a0ffeeddcc";
    stub.plan({ upFails: `upstream refused: token=${token} (authorization: Bearer ${token})` });
    const result = await blocked();
    expect(result.reason).toContain("upstream refused: token= [the rest of this line was removed]. Pylot has no box");
    expect(JSON.stringify(result)).not.toContain(token);
    expect(JSON.stringify(result)).not.toContain(token.slice(0, 16));
    // A short value in a quoted field, as a JSON body would carry it: gone from the result and from what goes to stderr.
    stub.plan({ upFails: 'the Worker answered 403 {"message":"denied","api_key":"k-123","session":"zq-77"}' });
    const asked = request();
    const named = provider(stub);
    const quoted = await new Relay({ grant: GRANT, start: () => named.launch(asked) }).navigate({ operation: "read", url: "https://example.com/" });
    for (const said of [quoted.reason ?? "", asked.lines.join("\n")]) {
      expect(said).toContain('the Worker answered 403 {"message":"denied","api_key": [the rest of this line was removed]. Pylot has no box');
      expect(said).not.toContain("k-123");
      expect(said).not.toContain("zq-77");
    }
    expect(plain(`'password' = hunter2 and more`)).toBe("'password' = [the rest of this line was removed]");
    // The user name and password of an address are not repeated.
    expect(plain("GET https://alice:hunter2@registry.example/navvi failed")).toBe("GET https://[removed]@registry.example/navvi failed");
    // What only mentions a credential stays: this is Pylot's own message for a wrong operator token.
    expect(plain("The Worker did not accept this operator token, or the origin is wrong")).toBe("The Worker did not accept this operator token, or the origin is wrong");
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

  it("copies no file the build did not make, and asks Pylot for nothing", async () => {
    // A file left in the build directory, as a local configuration with a credential would be.
    writeFileSync(join(stub.dir, "package/dist/local.env"), "API_TOKEN=made-up-value");
    const result = await blocked();
    expect(result.outcome).toBe("blocked");
    expect(result.reason).toMatch(/dist\/local\.env in .* is not a file the build makes\. Nothing was copied and no box was started/);
    expect(result.reason).not.toContain("made-up-value");
    expect(stub.calls()).toEqual([]);
  });

  it("copies no script the build did not make either: one with no source map that names it", async () => {
    writeFileSync(join(stub.dir, "package/dist/local-config.js"), "export const token = 'made-up-value';");
    const result = await blocked();
    expect(result.outcome).toBe("blocked");
    expect(result.reason).toMatch(/dist\/local-config\.js in .* is not a file the build makes\. Nothing was copied and no box was started/);
    expect(stub.calls()).toEqual([]);
  });

  it("asks Pylot for nothing when the browser's download command cannot be given", async () => {
    const result = await blocked({ browserDownload: () => { throw new Error("this release pins no download for that browser"); } });
    expect(result.outcome).toBe("blocked");
    expect(result.reason).toContain("this release pins no download for that browser");
    expect(stub.calls()).toEqual([]);
  });

  it("does not take a credential report that came with a failure for the report", async () => {
    stub.plan({ secretsExit: 1 });
    const result = await blocked();
    expect(result.reason).toMatch(/pylot did not say which credentials the recipe "browser-box" is given \(.*\), so it is not known to hold none\. No box was started/);
    expect(commands(stub)).toEqual(["recipes", "recipes"]);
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
    // Pylot calls this box ready from the moment it exists, and its navvi is up; it holds its answer to the tool listing until the test lets go.
    stub.plan({ holdsListing: true });
    const asked = request();
    const session = await provider(stub).launch(asked);
    expect(stub.box(session.id).state).toBe("ready");
    let ready = false;
    const waiting = session.ready().then(() => (ready = true));
    await until(() => stub.asked(session.id).includes("tools/list"));
    await new Promise((tick) => setTimeout(tick, 300));
    // The box has been "ready" all along, its navvi has answered `initialize`, and the listing has not come back: the session is not ready.
    expect(stub.asked(session.id)).toEqual(["initialize", "notifications/initialized", "tools/list"]);
    expect(ready).toBe(false);
    expect(asked.lines.join("\n")).not.toContain("is ready");
    stub.release("listing");
    await waiting;
    expect(stub.asked(session.id).slice(-3)).toEqual(["initialize", "notifications/initialized", "tools/list"]);
    expect(asked.lines.join("\n")).toMatch(new RegExp(`pylot: box ${session.id} is ready, \\d+ s after it was asked for; its lease ends at ${stub.box(session.id).expiresAt.replace(".", "\\.")}`));
    await session.close({ by: "navvi", reason: "the test was done" });
  });

  it("is closed without waiting out an install that is still under way", async () => {
    // The install in the box is never let go, and the start would wait a quarter of an hour for it.
    stub.plan({ holdsInstall: true });
    const session = await provider(stub).launch(request());
    const waiting = session.ready().then(() => "ready", () => "not ready");
    await until(() => commands(stub).includes("wait"));
    const began = Date.now();
    const receipt = await session.close({ by: "caller", reason: "the caller asked to close" });
    expect(Date.now() - began).toBeLessThan(30_000);
    expect(receipt).toMatchObject({ session: session.id, endedBy: "caller", browser: "ended" });
    expect(stub.box(session.id).state).toBe("terminated");
    expect(await waiting).toBe("not ready");
    // The navvi in the box was never started.
    expect(commands(stub)).not.toContain("forward");
  });

  it("is not reached after the lease has ended, however long the listing may be waited for", async () => {
    // The listing is never let go, and the wait for it would be a minute.
    stub.plan({ holdsListing: true });
    let skew = 0;
    const asked = request();
    const session = await provider(stub, { now: () => Date.now() + skew, waits: { readyMs: 60_000 } }).launch(asked);
    const waiting = session.ready().then(() => "ready", (error: unknown) => (error instanceof Error ? error.message : String(error)));
    await until(() => stub.asked(session.id).includes("tools/list"));
    // Forty minutes later the lease is over, and the listing has not come back.
    skew = 2_400_000;
    expect(await waiting).toBe(`the box's lease ended at ${stub.box(session.id).expiresAt}, before the navvi in it answered a tool listing`);
    expect(asked.lines.join("\n")).not.toContain("is ready");
    await session.close({ by: "navvi", reason: "the test was done" });
  });

  it("does not wait for an install past the end of the lease", async () => {
    // The install is never let go, and the wait for it would be a quarter of an hour. Once it has begun, the lease has five seconds left.
    stub.plan({ holdsInstall: true });
    let lease = Date.now() + 2_400_000;
    const now = (): number => (commands(stub).includes("submit-exec") ? lease - 5_000 : Date.now());
    const session = await provider(stub, { now }).launch(request());
    lease = Date.parse(stub.box(session.id).expiresAt);
    const began = Date.now();
    await expect(session.ready()).rejects.toThrow(/navvi could not be installed in the box.*no answer within 5 s/);
    expect(Date.now() - began).toBeLessThan(30_000);
    await session.close({ by: "navvi", reason: "the test was done" });
  });

  it("fails, and stops the box, when the navvi in the box never answers", async () => {
    stub.plan({ guest: "silent" });
    const named = provider(stub, { waits: { readyMs: 2_000 } });
    const relay = new Relay({ grant: GRANT, start: () => named.launch(request()) });
    const result = await relay.navigate({ operation: "read", url: "https://example.com/" });
    expect(result.outcome).toBe("blocked");
    expect(result.reason).toMatch(/the navvi in the box did not answer a tool listing within 2 s of being started \(the box answered 503\); Pylot says its command is running/);
    const [box] = stub.boxes();
    expect(box).toMatchObject({ state: "terminated", endReason: "operator_stop" });
    expect(result.receipt).toMatchObject({ session: box!.id, endedBy: "navvi", browser: "ended" });
  });

  it("goes on when the operator's log cannot be written, and still answers a close with its receipt", async () => {
    const session = await provider(stub).launch(request({ log: () => { throw new Error("EPIPE"); } }));
    await session.ready();
    // Pylot will not confirm the stop: the line about it cannot be written either, and the receipt is still returned.
    stub.plan({ downFails: "Cloudflare did not confirm shutdown of this devbox" });
    const receipt = await session.close({ by: "caller", reason: "the caller asked to close" });
    expect(receipt).toMatchObject({ session: session.id, endedBy: "caller", browser: "unknown" });
  });

  it("does not repeat a credential-like name the box lists as a tool", async () => {
    stub.plan({ tools: ["navigate", "api_key=k-123"] });
    const session = await provider(stub).launch(request());
    await expect(session.ready()).rejects.toThrow("the navvi in the box lists navigate, api_key= [the rest of this line was removed], and this server has navigate alone");
    await session.close({ by: "navvi", reason: "the test was done" });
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
    const relay = new Relay({ grant: GRANT, start: () => named.launch(request({ browser: "camoufox" })) });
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

  it("never sends the session's secret: it is in no command line, no file Pylot carries and no request", async () => {
    const named = provider(stub);
    const session = await named.launch(request());
    const navvi = await session.ready();
    await navvi.navigate({ operation: "read", url: "https://example.com/" });
    // The made-up navvi derived the secret as the guest does, and answered only what was proved with it.
    const secret = stub.secret(session.id);
    expect(secret.length).toBeGreaterThanOrEqual(43);
    expect(stub.asked(session.id)).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/call"]);
    // Pylot's push passes a file's contents through command lines in the box: what was pushed is as visible as an argument.
    const settings = stub.pushed().find((file) => /^\/tmp\/navvi-[0-9a-f]{8}\.json$/.test(file.dest))!;
    expect(Object.keys(JSON.parse(settings.contents) as object).sort()).toEqual(["argv", "key", "port"]);
    expect(settings.contents).not.toMatch(/secret|Bearer/i);
    // Every request carried a proof with its own count, and none carried the secret.
    const auths = stub.auths(session.id);
    expect(auths).toHaveLength(4);
    expect(auths.map((auth) => /^Navvi-Proof (\d+)\.[A-Za-z0-9_-]{43}$/.exec(auth)?.[1])).toEqual(["1", "2", "3", "4"]);
    expect(new Set(auths.map((auth) => auth.split(".")[1])).size).toBe(4);
    for (const seen of [readFileSync(join(stub.dir, "calls.jsonl"), "utf8"), ...stub.pushed().map((file) => file.contents), ...auths]) expect(seen).not.toContain(secret);
    // The settings file was removed here once it was copied in.
    const staged = stub.calls().find((call) => call[0] === "push" && call[2]!.endsWith("guest.json"))![2]!;
    expect(existsSync(staged)).toBe(false);
    await session.close({ by: "navvi", reason: "the test was done" });
    // And the copy of the package went with the session.
    expect(existsSync(resolve(staged, ".."))).toBe(false);
  });

  it("refuses here what the navvi in the box would refuse before asking its browser, and starts no box for it", async () => {
    const named = provider(stub);
    const relay = new Relay({ grant: GRANT, start: () => named.launch(request()) });
    const granted = ["https://example.com", "http://127.0.0.1:4101"];
    // An address with a password is not sent to a box, and is not repeated.
    expect(await relay.navigate({ operation: "read", url: "https://user:hunter2@example.com/inbox?x=1" })).toEqual({ outcome: "denied", source: "https://example.com/inbox", reason: "the address carries a user name or a password", granted });
    expect(await relay.navigate({ operation: "read", url: "https://elsewhere.example/" })).toEqual({ outcome: "denied", source: "https://elsewhere.example/", reason: "https://elsewhere.example is not a granted origin", granted });
    expect(await relay.navigate({ operation: "read", url: "file:///etc/passwd" })).toMatchObject({ outcome: "denied", reason: "only http and https addresses can be read" });
    expect(await relay.navigate({ operation: "read", url: "not an address" })).toMatchObject({ outcome: "denied", reason: "not a URL" });
    expect(stub.calls()).toEqual([]);
    // When the box cannot be started, the address in the failure is the one that was parsed.
    stub.plan({ upFails: "concurrent devbox limit reached" });
    expect(await relay.navigate({ operation: "read", url: "HTTPS://EXAMPLE.com" })).toMatchObject({ outcome: "blocked", source: "https://example.com/" });
  });

  it("keeps the page last read and its links as a browser on this machine would", async () => {
    const named = provider(stub);
    const relay = new Relay({ grant: GRANT, start: () => named.launch(request()) });
    expect((await relay.navigate({ operation: "read", url: "https://example.com/links" })).links![0]!.ref).toBe("p1-l1");
    // A refusal before the browser changes nothing: the page last read is still the page, and its link can still be followed.
    expect(await relay.navigate({ operation: "read", url: "https://elsewhere.example/" })).toMatchObject({ outcome: "denied" });
    expect(await relay.navigate({ operation: "follow" })).toMatchObject({ outcome: "denied", source: "https://example.com/links" });
    const [one] = stub.boxes();
    expect(await relay.navigate({ operation: "follow", ref: "p1-l1" })).toMatchObject({ outcome: "complete", source: `https://example.com/from-box-${one!.id}` });
    expect((await relay.navigate({ operation: "read", url: "https://example.com/links" })).links![0]!.ref).toBe("p3-l1");
    // The browser in the box failed: its navvi ended it and is back at the start, and so is this server.
    const crashed = await relay.navigate({ operation: "read", url: "https://example.com/crash" });
    expect(crashed).toMatchObject({ outcome: "blocked", receipt: { provider: "local-process" } });
    const [box] = stub.boxes();
    const asked = stub.asked(box!.id).length;
    expect(await relay.navigate({ operation: "follow", ref: "p3-l1" })).toEqual({ outcome: "denied", source: "about:blank", reason: '"p3-l1" is not a link of the page last read; read the page again and use a ref from that result' });
    expect(stub.asked(box!.id)).toHaveLength(asked);
    // The box is still the session: the next read goes to it.
    expect((await relay.navigate({ operation: "read", url: "https://example.com/links" })).links![0]!.ref).toBe("p4-l1");
    expect(stub.boxes()).toHaveLength(1);
    await relay.close({ by: "navvi", reason: "the test was done" });
  });

  it("names links with its own count, so a ref from a box that is gone is not a link of the next one", async () => {
    const named = provider(stub);
    const relay = new Relay({ grant: GRANT, start: () => named.launch(request()) });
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
    const relay = new Relay({ grant: GRANT, start: () => named.launch(request()) });
    expect((await relay.navigate({ operation: "read", url: "https://example.com/" })).outcome).toBe("complete");
    const [first] = stub.boxes();
    // Forty minutes later. Pylot has stopped the box at the end of its lease, and recorded it.
    skew = 2_400_000;
    stub.rewrite(first!.id, { state: "terminated", stoppedAt: first!.expiresAt, endReason: "lease_expired" });
    const late = await relay.navigate({ operation: "read", url: "https://example.com/" });
    expect(late.outcome).toBe("blocked");
    expect(late.reason).toBe(`the box's lease ended at ${first!.expiresAt}`);
    const receipt: CloseReceipt = { provider: "pylot", account: ACCOUNT, session: first!.id, endedBy: "provider", reason: `the box was not stopped by this close: Pylot recorded lease_expired at ${first!.expiresAt} (the box's lease ended at ${first!.expiresAt})`, closedAt: first!.expiresAt, browser: "ended" };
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
    const relay = new Relay({ grant: GRANT, start: () => named.launch(request()) });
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
    expect(result.receipt).toEqual({ provider: "pylot", account: ACCOUNT, session: id, endedBy: "provider", reason: expect.stringMatching(/^the box was not stopped by this close: Pylot recorded container_exited at 2027-01-02T07:00:00\.000Z \(the navvi in the box did not answer: /), closedAt: "2027-01-02T07:00:00.000Z", browser: "ended" });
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
    const relay = new Relay({ grant: GRANT, start: () => named.launch(request()) });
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

  it("does not take an operator's stop for its own when Pylot did not accept this stop", async () => {
    const session = await provider(stub).launch(request());
    // The record says an operator stopped the box, and this close's own stop was not answered: it may be this stop, or another operator's.
    stub.plan({ downFailsAfterStop: "The connection to the Worker failed (ECONNRESET)" });
    const receipt = await session.close({ by: "caller", reason: "the caller asked to close" });
    const box = stub.box(session.id);
    expect(receipt).toEqual({ provider: "pylot", account: ACCOUNT, session: session.id, endedBy: "provider", reason: `the caller asked to close; Pylot recorded operator_stop at ${box.stoppedAt}; Pylot did not confirm this close's own stop, so the stop it recorded is not known to be this one`, closedAt: box.stoppedAt, browser: "ended" });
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
    // The lease is over and Pylot is stopping the box: the first look finds it stopping, the second finds the stop recorded.
    stub.rewrite(session.id, { state: "terminating" });
    stub.plan({ settles: { state: "terminated", stoppedAt: "2027-01-02T07:40:03.000Z", endReason: "lease_expired" } });
    const receipt = await session.close({ by: "caller", reason: "the caller asked to close" });
    expect(commands(stub).filter((command) => command === "status").length).toBeGreaterThanOrEqual(3);
    expect(commands(stub)).not.toContain("down");
    expect(receipt).toEqual({ provider: "pylot", account: ACCOUNT, session: session.id, endedBy: "provider", reason: "the box was not stopped by this close: Pylot recorded lease_expired at 2027-01-02T07:40:03.000Z (the caller asked to close)", closedAt: "2027-01-02T07:40:03.000Z", browser: "ended" });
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
    // `up` has named its box and does not answer until the test lets go; the server stops in between.
    stub.plan({ holdsUp: true });
    const asked = request();
    const named = provider(stub);
    const relay = new Relay({ grant: GRANT, start: () => named.launch(asked) });
    const reading = relay.navigate(read);
    await until(() => commands(stub).includes("up"));
    expect(stub.boxes()).toEqual([]);
    const stopping = relay.stop({ by: "navvi", reason: "the server stopped" });
    stub.release("up");
    const receipt = await stopping;
    const [box] = stub.boxes();
    expect(box).toMatchObject({ state: "terminated", endReason: "operator_stop" });
    expect(receipt).toEqual({ provider: "pylot", account: ACCOUNT, session: box!.id, endedBy: "navvi", reason: `the server stopped; Pylot recorded operator_stop at ${box!.stoppedAt}`, closedAt: box!.stoppedAt, browser: "ended" });
    // The read that was waiting is answered with the same receipt, and nothing of the start ran after the stop.
    const result = await reading;
    expect(result).toMatchObject({ outcome: "blocked", reason: "the session was closed while its box was starting", receipt });
    const after = stub.calls().length;
    expect(await relay.navigate(read)).toEqual({ outcome: "blocked", source: "https://example.com/", reason: "the server is stopping, and no machine was asked for" });
    await new Promise((tick) => setTimeout(tick, 1_000));
    expect(stub.calls()).toHaveLength(after);
    expect(stub.boxes()).toHaveLength(1);
    expect(asked.lines.join("\n")).not.toContain("is ready");
  });

  it("does not call the box ready when the stop comes while its tool listing is on its way", async () => {
    stub.plan({ holdsListing: true });
    const asked = request();
    const named = provider(stub);
    const relay = new Relay({ grant: GRANT, start: () => named.launch(asked) });
    const reading = relay.navigate(read);
    await until(() => stub.boxes().length === 1 && stub.asked(stub.boxes()[0]!.id).includes("tools/list"));
    const receipt = await relay.stop({ by: "navvi", reason: "the server stopped" });
    expect(receipt).toMatchObject({ endedBy: "navvi", browser: "ended" });
    expect(await reading).toMatchObject({ outcome: "blocked", receipt });
    // The listing is let go after the stop: nothing is left to take it for ready.
    stub.release("listing");
    await new Promise((tick) => setTimeout(tick, 500));
    expect(asked.lines.join("\n")).not.toContain("is ready");
    expect(stub.boxes().map((box) => box.state)).toEqual(["terminated"]);
    // The copy of the package is gone with the session.
    const staged = stub.calls().find((call) => call[0] === "push")![2]!;
    expect(existsSync(resolve(staged, ".."))).toBe(false);
  });

  it("waits for a close that is under way, and answers with its receipt", async () => {
    stub.plan({ holdsDown: true });
    const named = provider(stub);
    const relay = new Relay({ grant: GRANT, start: () => named.launch(request()) });
    expect((await relay.navigate(read)).outcome).toBe("complete");
    const closing = relay.navigate({ operation: "close" });
    await until(() => commands(stub).includes("down"));
    // The close has let go of the session and Pylot has not stopped the box yet.
    const [box] = stub.boxes();
    expect(box!.state).toBe("ready");
    const stopping = relay.stop({ by: "navvi", reason: "the server stopped" });
    stub.release("down");
    const receipt = await stopping;
    expect(stub.box(box!.id).state).toBe("terminated");
    expect(receipt).toMatchObject({ session: box!.id, endedBy: "caller", browser: "ended" });
    expect((await closing).receipt).toEqual(receipt);
    expect(commands(stub).filter((command) => command === "down")).toHaveLength(1);
  });

  it("passes on what the provider said when the machine it was asked for was not given", async () => {
    stub.plan({ holdsUp: true, upFails: "The connection to the Worker failed (ECONNRESET)", upLeavesBox: true, downFails: "Cloudflare did not confirm shutdown of this devbox" });
    const named = provider(stub);
    const relay = new Relay({ grant: GRANT, start: () => named.launch(request()) });
    const reading = relay.navigate(read);
    await until(() => commands(stub).includes("up"));
    const stopping = relay.stop({ by: "navvi", reason: "the server stopped" });
    stub.release("up");
    const [left] = await stopping.then(
      () => [],
      (error: Error) => [error.message],
    );
    const [box] = stub.boxes();
    // The stop is the last chance to say that a box was left running, and how to stop it.
    expect(left).toContain(`a machine was being asked for when the server stopped, and the provider answered: pylot did not start a box on cloudflare/browser-box: The connection to the Worker failed (ECONNRESET). Box ${box!.id} was started, and Pylot did not confirm that it stopped`);
    expect(left).toContain(`down ${box!.id}`);
    expect((await reading).outcome).toBe("blocked");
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

  it("names the box that was left when it could not look and the stop was not confirmed either", async () => {
    stub.plan({ installExit: 1, installSays: "npm error network request to the registry failed", downFails: "Cloudflare did not confirm shutdown of this devbox" });
    const failed = await probeHosted(provider(stub), { browser: "chromium", account: ACCOUNT }).then(
      () => "",
      (error: Error) => error.message,
    );
    const [box] = stub.boxes();
    expect(failed).toContain("navvi could not be installed in the box (exit code 1)");
    expect(failed).toContain(`a machine the probe started was not confirmed ended`);
    expect(failed).toContain(`down ${box!.id}`);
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
  const post = (port: number, body: string, headers: Record<string, string>, path = "/rpc"): Promise<{ status: number; body: unknown }> =>
    new Promise((done, failed) => {
      const req = http.request({ host: "127.0.0.1", port, path, method: "POST", headers }, (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => done({ status: res.statusCode ?? 0, body: JSON.parse(text || "null") }));
      });
      req.on("error", failed);
      req.end(body);
    });

  /** A guest, and a way to prove messages to it with the secret this side derives, as the provider does. */
  const open = async (argv: string[]): Promise<{ guest: Guest; send: (body: unknown, path?: string) => Promise<{ status: number; body: unknown }>; secret: string }> => {
    const keys = sessionKeys();
    const guest = await startGuest({ port: 0, key: keys.shown, argv });
    const secret = sessionSecret(keys.privateKey, guest.key);
    let count = 0;
    const send = (body: unknown, path = "/rpc") => {
      const text = typeof body === "string" ? body : JSON.stringify(body);
      return post(guest.port, text, { authorization: proofOf(secret, ++count, text) }, path);
    };
    return { guest, send, secret };
  };

  it("puts the stdio of navvi mcp behind one port, and answers only to messages proved with the session's secret", async () => {
    const { guest, send, secret } = await open(["-e", ECHO, "mcp", "--provider", "local-process"]);
    try {
      expect(await send({ jsonrpc: "2.0", id: 7, method: "tools/list" })).toEqual({ status: 200, body: { jsonrpc: "2.0", id: 7, result: { method: "tools/list", argv: ["mcp", "--provider", "local-process"], seen: 1 } } });
      // A notification has no answer.
      expect(await send({ jsonrpc: "2.0", method: "notifications/initialized" })).toEqual({ status: 202, body: {} });
      // With no proof, the secret itself, the public key, a proof made with another secret, a proof of another body, a proof that was used, or at another path: the same answer.
      const body = JSON.stringify({ jsonrpc: "2.0", id: 8, method: "tools/call" });
      const refused: Array<[Record<string, string>, string]> = [
        [{}, "/rpc"],
        [{ authorization: `Bearer ${secret}` }, "/rpc"],
        [{ authorization: `Bearer ${guest.key}` }, "/rpc"],
        [{ authorization: proofOf("another secret", 50, body) }, "/rpc"],
        [{ authorization: proofOf(secret, 51, `${body} `) }, "/rpc"],
        [{ authorization: proofOf(secret, 2, body) }, "/rpc"],
        [{ authorization: proofOf(secret, 52, body) }, "/"],
      ];
      for (const [headers, path] of refused) expect(await post(guest.port, body, headers, path)).toEqual({ status: 404, body: { error: "not found" } });
      expect((await send("not json")).status).toBe(400);
      expect((await send([1, 2])).status).toBe(400);
      // A message over 1 MiB is not passed on.
      expect(await send({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { filler: "x".repeat(1_100_000) } })).toEqual({ status: 413, body: { error: "the message is larger than 1 MiB" } });
      // None of what was refused reached navvi: it has seen the first request, the notification, and now this one.
      expect(await send({ jsonrpc: "2.0", id: 10, method: "tools/list" })).toMatchObject({ status: 200, body: { result: { seen: 3 } } });
    } finally {
      await guest.close();
    }
    expect(await guest.ended).toBe(0);
  });

  it("does not take the same message twice", async () => {
    const { guest, secret } = await open(["-e", ECHO]);
    try {
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      const headers = { authorization: proofOf(secret, 5, body) };
      expect((await post(guest.port, body, headers)).status).toBe(200);
      // Someone who saw that request on its way cannot send it again, or an older one.
      expect((await post(guest.port, body, headers)).status).toBe(404);
      expect((await post(guest.port, body, { authorization: proofOf(secret, 4, body) })).status).toBe(404);
      expect((await post(guest.port, body, { authorization: proofOf(secret, 6, body) })).status).toBe(200);
    } finally {
      await guest.close();
    }
  });

  it("gives each session a secret of its own, which the public keys alone do not give", async () => {
    const keys = sessionKeys();
    const guest = await startGuest({ port: 0, key: keys.shown, argv: ["-e", ECHO] });
    try {
      const answered = await new Promise<string>((done, failed) => void http.get({ host: "127.0.0.1", port: guest.port, path: "/key" }, (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => done(text));
      }).on("error", failed));
      // The public half and nothing else.
      expect(JSON.parse(answered)).toEqual({ key: guest.key });
      const shown = guest.key;
      // Someone who saw both public halves and has a private half of their own derives another secret, and is refused.
      const other = sessionKeys();
      expect(sessionSecret(other.privateKey, shown)).not.toBe(sessionSecret(keys.privateKey, shown));
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      expect((await post(guest.port, body, { authorization: proofOf(sessionSecret(other.privateKey, shown), 1, body) })).status).toBe(404);
      expect((await post(guest.port, body, { authorization: proofOf(sessionSecret(keys.privateKey, shown), 1, body) })).status).toBe(200);
    } finally {
      await guest.close();
    }
  });

  it("says so when navvi mcp has ended, instead of waiting", async () => {
    const { guest, send } = await open(["-e", ECHO]);
    try {
      // The request that ends it gets no answer from it.
      expect(await send({ jsonrpc: "2.0", id: 1, method: "exit" })).toEqual({ status: 502, body: { error: "navvi mcp ended with exit code 3 before it answered" } });
      expect(await guest.ended).toBe(3);
      expect(await send({ jsonrpc: "2.0", id: 2, method: "tools/list" })).toEqual({ status: 502, body: { error: "navvi mcp has ended with exit code 3" } });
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
    // Here the box's navvi holds its tool listing until the test lets go, and the client is told to wait one second.
    stub.plan({ holdsListing: true });
    const { client, stderr } = await connectPylot(stub, { origins: ["https://example.com"] });
    try {
      const read = { name: "navigate", arguments: { operation: "read", url: "https://example.com/" } };
      await expect(client.callTool(read, undefined, { timeout: 1_000 })).rejects.toThrow(/timed out/i);
      stub.release("listing");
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

describe("the server, with a client that gave up on a start that then fails", () => {
  it("says on stderr at once which box was left and how to stop it, though nobody reads the tool result", async () => {
    stub.plan({ holdsUp: true, upFails: "The connection to the Worker failed (ECONNRESET)", upLeavesBox: true, downFails: "Cloudflare did not confirm shutdown of this devbox" });
    const { client, stderr } = await connectPylot(stub, { origins: ["https://example.com"] });
    try {
      await expect(client.callTool({ name: "navigate", arguments: { operation: "read", url: "https://example.com/" } }, undefined, { timeout: 1_000 })).rejects.toThrow(/timed out/i);
      // The client has stopped waiting and stays connected. The start fails now, leaves a box, and its stop is not confirmed.
      stub.release("up");
      await until(() => stub.boxes().length === 1 && stderr().includes("did not confirm that it stopped"));
      const [box] = stub.boxes();
      expect(stderr()).toContain(`navvi mcp: pylot: pylot did not start a box on cloudflare/browser-box: The connection to the Worker failed (ECONNRESET). Box ${box!.id} was started, and Pylot did not confirm that it stopped (Cloudflare did not confirm shutdown of this devbox); if it runs, it runs until its lease ends; stop it with: ${stub.command} devbox --provider cloudflare down ${box!.id}`);
    } finally {
      await client.close();
    }
  });
});

describe("the server, with a client that gave up on a box whose install then fails", () => {
  it("says on stderr at once that the box was not confirmed stopped, though nobody reads the tool result", async () => {
    stub.plan({ holdsInstall: true, installExit: 1, installSays: "npm error network", downFails: "Cloudflare did not confirm shutdown of this devbox" });
    const { client, stderr } = await connectPylot(stub, { origins: ["https://example.com"] });
    try {
      await expect(client.callTool({ name: "navigate", arguments: { operation: "read", url: "https://example.com/" } }, undefined, { timeout: 1_000 })).rejects.toThrow(/timed out/i);
      await until(() => commands(stub).includes("wait"));
      // The client has stopped waiting and stays connected. The install fails now, and the stop of its box is not confirmed.
      stub.release("install");
      await until(() => stderr().includes("was not confirmed stopped"));
      const [box] = stub.boxes();
      expect(box!.state).toBe("ready");
      // The line is made of what navvi knows about the box, not of what the install said.
      expect(stderr()).not.toContain("npm error network");
      expect(stderr()).toMatch(new RegExp(`navvi mcp: pylot: box ${box!.id} was not confirmed stopped: pylot did not confirm that the box stopped \\(Cloudflare did not confirm shutdown of this devbox\\)\\. Its lease ends at .*Stop it with: .* devbox --provider cloudflare down ${box!.id}`));
    } finally {
      await client.close();
    }
  });
});

describe("the server, when the client leaves in the middle", () => {
  /** The client leaves; once the server says it is stopping, what the stand-in holds is let go, and the server's last words are waited for. */
  const gone = async (client: Client, stderr: () => string, held: string, said: RegExp): Promise<void> => {
    const leaving = client.close();
    await until(() => stderr().includes("navvi mcp: stopping"));
    stub.release(held);
    await leaving;
    await until(() => said.test(stderr()), 10_000).catch(() => undefined);
  };

  it("waits for a close the caller asked for, and says on stderr that the box was not confirmed stopped", async () => {
    const { client, stderr } = await connectPylot(stub, { origins: ["https://example.com"] });
    const call = (operation: string) => client.callTool({ name: "navigate", arguments: { operation, url: "https://example.com/" } }, undefined, { timeout: 30_000 });
    expect((await call("read")).structuredContent).toMatchObject({ outcome: "complete" });
    const [box] = stub.boxes();
    // Pylot is asked to stop the box and will not confirm it. The caller asks to close and leaves before the answer.
    stub.plan({ holdsDown: true, downFails: "Cloudflare did not confirm shutdown of this devbox" });
    void call("close").catch(() => undefined);
    await until(() => commands(stub).includes("down"));
    await gone(client, stderr, "down", /was not confirmed ended/);
    // Nobody read the tool result: why the stop is not confirmed is on stderr, with the box and the command that stops it.
    expect(stderr()).toContain(`navvi mcp: pylot: box ${box!.id} was not confirmed stopped: pylot did not confirm that the box stopped (Cloudflare did not confirm shutdown of this devbox)`);
    expect(stderr()).toContain(`navvi mcp: the session ${box!.id} on pylot was not confirmed ended`);
    expect(stderr()).toContain(`down ${box!.id}`);
  });

  it("does not repeat what the install said when the stop of its box is not confirmed as the client leaves", async () => {
    stub.plan({ holdsInstall: true, installExit: 1, installSays: "npm error network", holdsDown: true, downFails: "Cloudflare did not confirm shutdown of this devbox" });
    const { client, stderr } = await connectPylot(stub, { origins: ["https://example.com"] });
    void client.callTool({ name: "navigate", arguments: { operation: "read", url: "https://example.com/" } }, undefined, { timeout: 30_000 }).catch(() => undefined);
    await until(() => commands(stub).includes("wait"));
    // The install fails, and the stop that follows is held while the client leaves.
    stub.release("install");
    await until(() => commands(stub).includes("down"));
    await gone(client, stderr, "down", /was not confirmed ended/);
    const [box] = stub.boxes();
    expect(stderr()).toContain(`navvi mcp: pylot: box ${box!.id} was not confirmed stopped: pylot did not confirm that the box stopped (Cloudflare did not confirm shutdown of this devbox)`);
    expect(stderr()).toContain(`navvi mcp: the session ${box!.id} on pylot was not confirmed ended`);
    expect(stderr()).not.toContain("npm error network");
  });

  it("says on stderr what became of a box whose start failed after the caller had left", async () => {
    stub.plan({ holdsUp: true, upFails: "The connection to the Worker failed (ECONNRESET)", upLeavesBox: true, downFails: "Cloudflare did not confirm shutdown of this devbox" });
    const { client, stderr } = await connectPylot(stub, { origins: ["https://example.com"] });
    void client.callTool({ name: "navigate", arguments: { operation: "read", url: "https://example.com/" } }, undefined, { timeout: 30_000 }).catch(() => undefined);
    await until(() => commands(stub).includes("up"));
    await gone(client, stderr, "up", /was not closed/);
    const [box] = stub.boxes();
    expect(stderr()).toContain(`navvi mcp: the session was not closed: a machine was being asked for when the server stopped, and the provider answered: pylot did not start a box on cloudflare/browser-box: The connection to the Worker failed (ECONNRESET). Box ${box!.id} was started, and Pylot did not confirm that it stopped`);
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
