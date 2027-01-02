// Installs the packed package the way the README says, with no lockfile and
// today's registry, then follows the README's first run with each browser and
// reads a page through the installed `navvi mcp`.
// The lockfile hides dependency skew from every other check in this repository.
//   node scripts/check-packed-install.mjs [path/to/navvi.tgz]
// Needs `npm run build` first and the network: npm's registry and both browser
// downloads. The browsers go to a temporary directory. No model is called.
// In the run before each download every `fetch` is refused: finding that the
// browser is missing must not need one.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const work = realpathSync(mkdtempSync(join(tmpdir(), "navvi-packed-")));
const prefix = join(work, "global");
const cwd = join(work, "empty");
const installed = join(prefix, "lib", "node_modules", "navvi");
// Each browser lands in its own empty directory, so a browser this machine
// already has cannot hide a missing download.
const env = {
  ...process.env,
  PATH: `${join(prefix, "bin")}:${process.env.PATH}`,
  PLAYWRIGHT_BROWSERS_PATH: join(work, "playwright-browsers"),
  CAMOUFOX_INSTALL_DIR: join(work, "camoufox"),
  NAVVI_SKIP_BROWSER_DOWNLOAD: "1",
};
delete env.NAVVI_BROWSER;
// A GitHub token is for the Camoufox download alone (its release lookup is rate
// limited without one); npm, navvi and Playwright never see it.
const githubToken = process.env.GITHUB_TOKEN;
delete env.GITHUB_TOKEN;
delete env.GH_TOKEN;
const pins = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const DOWNLOADS = {
  chromium: ["npx", `playwright@${pins.dependencies.playwright}`, "install", "chromium"],
  camoufox: ["npx", `camoufox-js@${pins.optionalDependencies["camoufox-js"]}`, "fetch"],
};
// Loaded into the run that has no browser yet. Every `fetch` is named on stderr,
// which breaks the one-line check, and answered the way GitHub answers a caller
// over its rate limit. That answer is what made this run end in a stack trace.
const noNetwork = join(work, "no-network.mjs");
writeFileSync(
  noNetwork,
  'globalThis.fetch = async (input) => {\n  console.error(`unexpected request: ${input?.url ?? input}`);\n  return new Response("", { status: 403 });\n};\n',
);
const NO_NETWORK = { NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${pathToFileURL(noNetwork).href}`].filter(Boolean).join(" ") };
const npm = (args, dir) => execFileSync("npm", args, { cwd: dir, env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
const say = (line) => console.log(`check-packed-install: ${line}`);

const page = (name, price) => `<!doctype html><title>${name}</title><main><h1>${name}</h1><p class="price">${price}</p></main>`;
const PAGES = { "/product/red-mug.html": page("Red Mug", "$12.00"), "/product/blue-bowl.html": page("Blue Bowl", "$18.50") };
const requested = new Set();
const server = createServer((req, res) => {
  const body = PAGES[req.url];
  if (body) requested.add(req.url);
  res.writeHead(body ? 200 : 404, { "content-type": "text/html" }).end(body ?? "not found");
});

/** Runs one command in the empty directory and returns its exit code and output. */
function run(command, args, { timeout = 180_000, extraEnv = {} } = {}) {
  return new Promise((done) => {
    const child = spawn(command, args, { cwd, env: { ...env, ...extraEnv }, timeout, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("error", (error) => done({ code: -1, output: `${output}${error}` }));
    child.on("close", (code) => done({ code, output }));
  });
}

/**
 * The first run of one browser, as a new user meets it: the crawl stops with
 * one line naming the pinned download command, the README gives the same
 * command, the command works, and the same crawl then reads both pages.
 */
async function firstRun(browser, flags, urls) {
  const label = flags.length ? `${browser} (${flags.join(" ")})` : `${browser} (default)`;
  const crawl = ["product", ...urls, "--mode", "record", "--fields", "name,price:money", "--allow-private-host", "127.0.0.1", "--chooser", "agent", "--agent-mode", "file", ...flags];
  const download = DOWNLOADS[browser];
  const command = download.join(" ");

  const before = await run("navvi", crawl, { extraEnv: NO_NETWORK });
  const said = before.output.trim();
  // The whole output, not its last line: anything above it that names another download sends people to the wrong build.
  if (before.code !== 1 || said.includes("\n") || !said.startsWith("navvi: ") || !said.includes("is not downloaded") || !said.includes(`Run \`${command}\``)) {
    throw new Error(`${label}: with no browser downloaded the crawl should exit 1 with one line naming \`${command}\`; exit ${before.code}\n${before.output}`);
  }
  say(`${label}: without the browser, navvi says only: ${said}`);
  if (!readFileSync(join(installed, "README.md"), "utf8").includes(command)) throw new Error(`${label}: the README does not give the command navvi prints: ${command}`);

  const extraEnv = browser === "camoufox" && githubToken ? { GITHUB_TOKEN: githubToken } : {};
  const fetched = await run(download[0], download.slice(1), { timeout: 900_000, extraEnv });
  if (fetched.code !== 0) throw new Error(`${label}: \`${command}\` ended with exit ${fetched.code}\n${fetched.output}`);
  say(`${label}: \`${command}\` finished`);

  requested.clear();
  const after = await run("navvi", crawl);
  // Exit 3 with a questions file: the browser read the pages and the compiler wants answers.
  if (after.code !== 3 || !/needs_human/.test(after.output)) throw new Error(`${label}: the first crawl ended with exit ${after.code}, expected 3 (needs_human)\n${after.output}`);
  if (requested.size !== urls.length) throw new Error(`${label}: the browser asked for ${requested.size} of the ${urls.length} pages\n${after.output}`);
  const questionsFile = /^\s*questions: (.+)$/m.exec(after.output)?.[1];
  const questions = questionsFile && existsSync(questionsFile) ? JSON.parse(readFileSync(questionsFile, "utf8")).questions : undefined;
  if (!Array.isArray(questions) || questions.length === 0) throw new Error(`${label}: the run parked no questions in ${questionsFile}\n${after.output}`);
  say(`${label}: the first crawl read ${requested.size} pages and parked ${questions.length} questions (exit 3)`);
}

/**
 * The installed `navvi mcp`, spoken to the way an MCP client does: one JSON
 * message per line over stdio. It must list one tool and read a page with it.
 */
async function mcpRun(browser, flags, url) {
  const label = flags.length ? `${browser} (${flags.join(" ")})` : `${browser} (default)`;
  const child = spawn("navvi", ["mcp", "--provider", "local-process", "--allow-origin", new URL(url).origin, "--allow-private-host", "127.0.0.1", ...flags], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const waiting = new Map();
  let buffer = "";
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      waiting.get(message.id)?.(message);
    }
  });
  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  let nextId = 0;
  const ask = (method, params) =>
    new Promise((done, failed) => {
      const id = ++nextId;
      const timer = setTimeout(() => failed(new Error(`${label}: navvi mcp did not answer ${method} in 120 s\n${stderr}`)), 120_000);
      waiting.set(id, (message) => {
        clearTimeout(timer);
        if (message.error) failed(new Error(`${label}: navvi mcp answered ${method} with ${JSON.stringify(message.error)}\n${stderr}`));
        else done(message.result);
      });
      send({ id, method, params });
    });
  try {
    await ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "check-packed-install", version: "0" } });
    send({ method: "notifications/initialized" });
    const names = (await ask("tools/list", {})).tools.map((tool) => tool.name);
    if (names.join() !== "navigate") throw new Error(`${label}: navvi mcp lists ${JSON.stringify(names)}, expected only navigate`);
    const page = (await ask("tools/call", { name: "navigate", arguments: { operation: "read", url } })).structuredContent;
    if (page?.outcome !== "complete" || page.title !== "Red Mug" || !page.text.includes("$12.00")) throw new Error(`${label}: navvi mcp did not read the page: ${JSON.stringify(page)}\n${stderr}`);
    say(`${label}: navvi mcp lists one tool, navigate, and read "${page.title}" as ${page.outcome} with ${page.driver}`);
  } finally {
    const ended = new Promise((done) => child.once("close", done));
    child.stdin.end();
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    await ended;
    clearTimeout(timer);
  }
}

let failure = null;
try {
  let tarball = process.argv[2] && resolve(process.argv[2]);
  if (!tarball) {
    // `--ignore-scripts` keeps npm's JSON output free of script output.
    const [packed] = Object.values(JSON.parse(npm(["pack", "--json", "--ignore-scripts", "--pack-destination", work], root)));
    tarball = join(work, packed.filename);
  }
  mkdirSync(cwd);
  npm(["install", "--global", "--prefix", prefix, "--no-audit", "--no-fund", tarball], cwd);

  const from = (path, name) => realpathSync(createRequire(path).resolve(name));
  const navvi = join(installed, "package.json");
  const cores = {
    apify: from(from(navvi, "apify"), "@crawlee/core"),
    crawler: from(from(from(navvi, "crawlee"), "@crawlee/basic"), "@crawlee/core"),
  };
  for (const [who, path] of Object.entries(cores)) {
    const { version } = JSON.parse(readFileSync(join(dirname(path), "package.json"), "utf8"));
    say(`${who} loads @crawlee/core ${version}`);
  }
  if (cores.apify !== cores.crawler) throw new Error("apify and the crawler load different copies of @crawlee/core");

  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  const urls = Object.keys(PAGES).map((path) => `http://127.0.0.1:${server.address().port}${path}`);
  await firstRun("chromium", ["--browser", "chromium"], urls);
  await mcpRun("chromium", ["--browser", "chromium"], urls[0]);
  await firstRun("camoufox", [], urls);
  await mcpRun("camoufox", [], urls[0]);
} catch (error) {
  failure = String(error?.stack ?? error);
} finally {
  server.close();
  rmSync(work, { recursive: true, force: true, maxRetries: 3 });
}
if (failure) {
  console.error(`check-packed-install: ${failure}`);
  process.exit(1);
}
