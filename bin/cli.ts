#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Actor } from "apify";
import { LogLevel, MemoryStorage, log as crawleeLog } from "crawlee";
import type { RunStatus } from "../src/billing/budget.js";
import { parseArgs, usage, type CliArgs } from "../src/cli/args.js";
import { NotifyConfigurationError, createNotifier } from "../src/cli/notify.js";
import { formatRows, type OutputFormat, type Row } from "../src/cli/output.js";
import { createChooser, findOnPath, HARNESS_LABEL, loadAnswersFile, mergeAnswers, missingCredentialsMessage, NavviError, NeedsHumanError, readQuestionsFile, resolveDefaultChooser, type Chooser, type StoredAnswer } from "../src/chooser/index.js";
import { bank, UnknownHeuristicError, type Overrides } from "../src/heuristics/index.js";
import { missingBrowserMessage, type BrowserPins } from "../src/browser/relaunch.js";
import { defaultBrowser, isAllowedUrl, parseFieldSpecs, type Chooser as ChooserId, type SourceSelection } from "../src/input/schema.js";
import { chooserLines, heuristicBlock, heuristicsBlock, makeStatus, makeStop, specBlock, workBlock } from "../src/cli/render.js";
import { make as runMake, openPages, writeCompiledTemplate, type MakeStatus, type WrittenArtifacts } from "../src/make/index.js";
import { briefToSpec, SpecParseError } from "../src/spec/spec.js";
import { RubricSchema, type Rubric } from "../src/spec/schema.js";
import { run as runNavvi, type RunSummary } from "../src/main.js";
import type { Notifier } from "../src/prestep/human.js";
import type { CompiledTemplate, CrawlActor, CrawlDeps } from "../src/replay/crawler.js";
import { secretEnvName } from "../src/secrets/resolve.js";
import { BUNDLE_ENV, gatherSecrets, openBundle, sealBundle, SecretsBundleError } from "../src/secrets/bundle.js";

/**
 * U17 / R35: `npx navvi "<prompt>" <url...>`. Runnable by an agent without
 * reading code: data on stdout (or --out), a human summary on stderr, and
 * exit codes that say what to do next. With the agent chooser in stdio mode
 * the question batches share stdout with nothing else: the data is printed
 * only once the run has ended.
 */

export type RunFn = (raw: unknown, deps?: CrawlDeps) => Promise<RunSummary>;

export interface CliIo {
  /** `null` when the host has no stdin; the agent chooser then parks its questions. */
  stdin: NodeJS.ReadableStream | null;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** Injectable for tests; defaults to `run` from src/main.ts. */
  run?: RunFn | undefined;
  fetch?: typeof fetch | undefined;
  /** How a missing `--secret` is asked for on a TTY; defaults to a hidden prompt on stdin. */
  promptSecret?: ((name: string) => Promise<string | null>) | undefined;
}

export const EXIT = { ok: 0, short: 1, configuration: 2, needsHuman: 3, budget: 4 } as const;

class CliError extends Error {
  constructor(
    message: string,
    readonly code: number = EXIT.configuration,
  ) {
    super(message);
    this.name = "CliError";
  }
}

export function exitCodeFor(status: RunStatus): number {
  switch (status) {
    case "succeeded":
      return EXIT.ok;
    case "configuration_error":
      return EXIT.configuration;
    case "needs_human":
      return EXIT.needsHuman;
    case "budget_exhausted":
    case "model_unavailable":
    case "charge_limit":
      return EXIT.budget;
    // Rows went out with a requested field null on every one: short of what was asked.
    case "partial":
    case "no_items_found":
    case "drift":
    case "blocked_bot_detection":
    case "blocked_login_required":
    case "blocked_no_progress":
      return EXIT.short;
  }
}

interface PackageJson {
  name?: string;
  version?: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

function packageJson(): PackageJson {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 5; i++) {
    const file = join(dir, "package.json");
    if (existsSync(file)) {
      const pkg = JSON.parse(readFileSync(file, "utf8")) as PackageJson;
      if (pkg.name === "navvi" && pkg.version) return pkg;
    }
    dir = dirname(dir);
  }
  return {};
}

export function packageVersion(): string {
  return packageJson().version ?? "0.0.0";
}

/** The browser packages at the versions this release pins, for the download commands. */
export function browserPins(): BrowserPins {
  const pkg = packageJson();
  return { playwright: pkg.dependencies?.playwright ?? "latest", camoufox: pkg.optionalDependencies?.["camoufox-js"] ?? "latest" };
}

// ---------------------------------------------------------------- secrets

async function collectSecrets(args: CliArgs, io: CliIo): Promise<Record<string, string>> {
  const secrets: Record<string, string> = {};
  if (args.secretsFile) {
    const file = resolve(io.cwd, args.secretsFile);
    let parsed: unknown;
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      throw new CliError(`--secrets-file ${args.secretsFile}: ${error instanceof Error && "code" in error ? String(error.code) : "cannot read the file"}`);
    }
    try {
      parsed = JSON.parse(text);
    } catch {
      // The parser's message quotes the file around the error: never echo secret material to stderr.
      throw new CliError(`--secrets-file ${args.secretsFile} is not valid JSON`);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new CliError(`--secrets-file ${args.secretsFile} must be a JSON object of name -> value`);
    for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value !== "string") throw new CliError(`--secrets-file ${args.secretsFile}: secret "${name}" is not a string`);
      secrets[name] = value;
    }
  }
  for (const name of args.secrets) {
    const envName = secretEnvName(name);
    const fromEnv = io.env[envName];
    if (fromEnv !== undefined && fromEnv.length > 0) {
      secrets[name] = fromEnv;
      continue;
    }
    const asked = await (io.promptSecret ?? defaultSecretPrompt(io))(name);
    if (asked === null) throw new CliError(`--secret ${name}: set ${envName} in the environment (or run on a TTY to be prompted). Never pass the value on the command line.`);
    secrets[name] = asked;
  }
  return secrets;
}

/** Hidden prompt on a TTY stdin; `null` when there is no TTY to ask on. */
function defaultSecretPrompt(io: CliIo): (name: string) => Promise<string | null> {
  return (name) => {
    const stdin = io.stdin as (NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?: (raw: boolean) => void }) | null;
    if (!stdin?.isTTY || typeof stdin.setRawMode !== "function") return Promise.resolve(null);
    return new Promise((done) => {
      let value = "";
      io.stderr.write(`Secret ${name} (hidden): `);
      stdin.setRawMode!(true);
      stdin.resume();
      const onData = (chunk: Buffer | string) => {
        for (const ch of chunk.toString()) {
          if (ch === "\r" || ch === "\n") {
            stdin.removeListener("data", onData);
            stdin.setRawMode!(false);
            stdin.pause();
            io.stderr.write("\n");
            done(value);
            return;
          }
          if (ch === "\u0003") {
            stdin.removeListener("data", onData);
            stdin.setRawMode!(false);
            io.stderr.write("\n");
            done(null);
            return;
          }
          if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
          else value += ch;
        }
      };
      stdin.on("data", onData);
    });
  };
}

/**
 * U15: `navvi secrets seal|list`. Seal prints the armored bundle and nothing
 * else on stdout (or writes it 0600 with --out); the names it sealed go to
 * stderr. No value and no passphrase is ever printed.
 */
async function secretsCommand(args: CliArgs, io: CliIo): Promise<number> {
  const command = args.secretsCommand!;
  const passphrase = io.env[command.passphraseEnv] ?? "";
  if (command.verb === "list") {
    let armored: string | undefined;
    if (command.bundleIn) {
      try {
        armored = readFileSync(resolve(io.cwd, command.bundleIn), "utf8");
      } catch (error) {
        throw new CliError(`--in ${command.bundleIn}: ${error instanceof Error && "code" in error ? String(error.code) : "cannot read the file"}`);
      }
    } else {
      armored = io.env[BUNDLE_ENV];
    }
    if (!armored) throw new CliError(`no bundle: set ${BUNDLE_ENV} or give --in <file>`);
    if (!passphrase) throw new CliError(`set ${command.passphraseEnv} to the passphrase the bundle was sealed with`);
    const names = [...(await openBundle(armored, passphrase)).keys()].sort();
    io.stdout.write(names.map((name) => `${name}\n`).join(""));
    return EXIT.ok;
  }
  if (passphrase.length < 12) {
    throw new CliError(`set ${command.passphraseEnv} to a passphrase of at least 12 characters (e.g. \`openssl rand -base64 32\`) before sealing; it becomes the second secret the run needs`);
  }
  const { secrets, problems } = await gatherSecrets(command.sources, { env: io.env, cwd: io.cwd });
  const wanted = [...new Set(command.sources.map((source) => source.name).filter((name): name is string => name !== undefined))];
  const unanswered = wanted.filter((name) => secrets[name] === undefined);
  const fileFailed = command.sources.some((source) => source.name === undefined && problems.some((line) => line.startsWith(`${source.from}:`)));
  for (const line of problems) io.stderr.write(`navvi: ${line}\n`);
  if (unanswered.length > 0 || fileFailed) {
    throw new CliError(unanswered.length > 0 ? `nothing sealed: no source answered ${unanswered.join(", ")}` : "nothing sealed: a secrets file could not be read");
  }
  if (Object.keys(secrets).length === 0) throw new CliError("nothing sealed: the sources held no secrets");
  const armored = await sealBundle(secrets, passphrase);
  const names = Object.keys(secrets).sort();
  if (args.out) {
    const file = resolve(io.cwd, args.out);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${armored}\n`, { mode: 0o600 });
    chmodSync(file, 0o600);
    if (!args.quiet) io.stderr.write(`navvi: sealed ${names.length} secret${names.length === 1 ? "" : "s"} (${names.join(", ")}) -> ${file}\n`);
  } else {
    io.stdout.write(`${armored}\n`);
    if (!args.quiet) io.stderr.write(`navvi: sealed ${names.length} secret${names.length === 1 ? "" : "s"} (${names.join(", ")}); set the line above as ${BUNDLE_ENV} and the passphrase as NAVVI_SECRETS_PASSPHRASE\n`);
  }
  return EXIT.ok;
}

// ---------------------------------------------------------------- input

/**
 * A prompt is read by the writer before any page is opened, so a start URL
 * that does not exist used to cost a model call and then end in
 * `no_items_found` with nothing saying why. One plain GET per start URL is
 * cheaper than that call. Only 404 and 410 count: a 403 or a timeout may be a
 * WAF refusing a non-browser client, which the browser may well get past. A
 * run with secrets or a named profile is not probed, because a page behind a
 * login can answer 404 to a visitor who has none.
 *
 * Every start URL gone (and no --from-url list to bring others) stops the run
 * here, naming them. Some gone is a warning, and the run reads the rest.
 */
async function refuseGoneStartUrls(args: CliArgs, io: CliIo): Promise<void> {
  if (!io.fetch || args.urls.length === 0) return;
  const probe = io.fetch;
  const statuses = await Promise.all(
    args.urls.map(async (url) => {
      if (!isAllowedUrl(url, args.allowPrivateHosts)) return null;
      try {
        const response = await probe(url, { method: "GET", redirect: "follow", signal: AbortSignal.timeout(10_000) });
        await response.body?.cancel().catch(() => undefined);
        return response.status === 404 || response.status === 410 ? { url, status: response.status } : null;
      } catch {
        return null;
      }
    }),
  );
  const gone = statuses.filter((entry): entry is { url: string; status: number } => entry !== null);
  if (gone.length === 0) return;
  const named = gone.map((entry) => `${entry.url} (${entry.status})`).join(", ");
  if (gone.length === args.urls.length && args.fromUrls.length === 0) {
    throw new NavviError("no_items_found", `every start URL answered not found before the prompt was read, so no model was asked: ${named}`);
  }
  if (!args.quiet) io.stderr.write(`navvi: ${gone.length === 1 ? "a start URL answers" : "start URLs answer"} not found and will read nothing: ${named}\n`);
}

/** The raw run input: run() validates it and parses a prompt-only input through the chooser (KTD11). */
function rawInput(args: CliArgs, io: CliIo, secrets: Record<string, string>, sources: SourceSelection): Record<string, unknown> {
  const hasSecrets = Object.keys(secrets).length > 0;
  const structured = Boolean(args.mode && args.fields && args.fields.length > 0);
  const base: Record<string, unknown> = {
    startUrls: args.urls,
    urlLists: args.fromUrls,
    allowedDomains: args.allowDomains,
    allowPrivateHosts: args.allowPrivateHosts,
    allowMutations: args.allowMutations,
    freshProfile: args.freshProfile,
    headed: args.headed,
    forceRecompile: args.forceRecompile,
    secrets,
    // U14: `chooser` keeps carrying the resolved decider, so an input dumped from
    // a summary still replays on a build that only knows the old field.
    chooser: sources.decider,
    decider: sources.decider,
    browser: args.browser ?? defaultBrowser(io.env),
  };
  if (sources.writer) base.writer = sources.writer;
  if (sources.deciderTransport) base.deciderTransport = sources.deciderTransport;
  if (args.prompt) base.prompt = args.prompt;
  // With --mode and --fields the prompt is not parsed; it still names the records for the compile questions.
  if (args.prompt && structured) base.description = args.prompt;
  if (args.mode) base.mode = args.mode;
  if (args.fields) base.fields = parseFieldSpecs(args.fields);
  if (args.goal) base.goal = args.goal;
  if (args.maxPages !== undefined) base.maxPages = args.maxPages;
  if (args.maxItems !== undefined) base.maxItems = args.maxItems;
  if (args.followDetails) base.followDetailPages = true;
  if (args.detailFields) base.detailFields = parseFieldSpecs(args.detailFields);
  const profile = args.profile ?? (hasSecrets ? "local" : undefined);
  if (profile) base.profile = profile;
  if (args.scriptId) base.scriptId = args.scriptId;
  return base;
}

// ---------------------------------------------------------------- storage

interface RunStorage {
  actor: CrawlActor;
  items(): Promise<Row[]>;
  dispose(): Promise<void>;
}

/** Local storage under `--storage`: scrapers and profiles persist, the run's dataset is read back and dropped. */
async function openStorage(storageDir: string): Promise<RunStorage> {
  mkdirSync(storageDir, { recursive: true });
  const storage = new MemoryStorage({ localDataDirectory: storageDir, persistStorage: true, writeMetadata: false });
  const actor = new Actor({ storageClient: storage });
  // Local init only: no platform env, no graceful-shutdown handlers; exit({ exit: false }) tears the client down.
  await actor.init({ storage, gracefulShutdown: false });
  const datasetName = `run-${randomBytes(4).toString("hex")}`;
  const wrapped: CrawlActor = {
    openKeyValueStore: (name) => actor.openKeyValueStore(name),
    openDataset: () => actor.openDataset(datasetName),
    isAtHome: () => false,
    config: actor.config,
  };
  return {
    actor: wrapped,
    async items() {
      const dataset = await actor.openDataset(datasetName);
      const rows: Row[] = [];
      const limit = 1000;
      for (let offset = 0; ; offset += limit) {
        const page = await dataset.getData({ offset, limit });
        rows.push(...(page.items as Row[]));
        if (page.items.length < limit) break;
      }
      return rows;
    },
    async dispose() {
      const dataset = await actor.openDataset(datasetName);
      await dataset.drop().catch(() => undefined);
      await actor.exit({ exit: false }).catch(() => undefined);
    },
  };
}

// ---------------------------------------------------------------- reporting

function summaryBlock(summary: RunSummary, dataLine: string): string {
  const lines = [`navvi: status ${summary.status}${summary.message ? ` — ${summary.message}` : ""}`];
  lines.push(`  items ${summary.items}  pages ${summary.pages}  templates ${summary.templates}  cache hit ${summary.cacheHit ? "yes" : "no"}`);
  if (summary.chooser) lines.push(...chooserLines(summary.chooser));
  else lines.push("  chooser: none (no model call)");
  lines.push(`  healing events ${summary.healingEvents.length}  unmapped candidates ${summary.unmappedCandidates.length}  unhealed ${summary.unhealed}`);
  if (summary.fieldsNotFound.length > 0) lines.push(`  fields not found: ${summary.fieldsNotFound.join(", ")}`);
  // Pages that yielded no row, by why: what a person reads to tell a dead list
  // entry from a flaky site from a block, without opening the run's records.
  const noRow = [
    ["dead", summary.deadPages?.count],
    ["transient", summary.transientPages?.count],
    ["blocked", summary.blockedPages],
    ["unsettled", summary.unsettledPages?.count],
    ["no payload", summary.noPayloadPages?.count],
    ["empty listings", summary.emptyListings?.count],
    ["off template", summary.offTemplate?.count],
  ].filter((entry): entry is [string, number] => typeof entry[1] === "number" && entry[1] > 0);
  if (noRow.length > 0) lines.push(`  no row: ${noRow.map(([label, count]) => `${label} ${count}`).join("  ")}`);
  for (const drift of summary.optionalDrift ?? []) lines.push(`  optional drift: ${drift.field} empty on ${drift.pages} pages, filled on ${drift.filled}`);
  if (dataLine) lines.push(`  ${dataLine}`);
  return lines.join("\n") + "\n";
}

function needsHumanBlock(token: string | undefined, questionsFile: string | undefined, message: string | undefined): string {
  const lines = ["navvi: needs_human — the agent chooser needs answers before the run can continue."];
  if (message) lines.push(`  ${message}`);
  if (questionsFile) lines.push(`  questions: ${questionsFile}`);
  if (token) {
    lines.push(`  token: ${token}`);
    lines.push(`  Read the questions file, write {"answers":[{"id":"<question id>","index":<option index, null for none, 1/0 for booleans>,"text":"<text questions only>"}]}`);
    lines.push(`  to a file, then rerun the same command and flags with: --answers <answers.json> --resume ${token}`);
    lines.push(`  Only this batch is needed; earlier answers are carried forward. A later park prints a new token: resume with the latest one.`);
  }
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------- main

export async function main(argv: readonly string[], io: CliIo): Promise<number> {
  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    // One line and a pointer: the full usage buried the error under a hundred lines.
    io.stderr.write(`navvi: ${parsed.error}\nrun navvi --help for usage\n`);
    return EXIT.configuration;
  }
  const args = parsed.args;
  if (args.help) {
    io.stdout.write(usage());
    return EXIT.ok;
  }
  if (args.version) {
    io.stdout.write(`${packageVersion()}\n`);
    return EXIT.ok;
  }
  if (args.command === "heuristics") {
    try {
      return heuristics(args, io);
    } catch (error) {
      if (error instanceof UnknownHeuristicError) {
        io.stderr.write(`navvi: ${error.message}\n`);
        return EXIT.configuration;
      }
      throw error;
    }
  }
  if (args.command === "secrets") {
    try {
      return await secretsCommand(args, io);
    } catch (error) {
      if (error instanceof CliError || error instanceof SecretsBundleError) {
        io.stderr.write(`navvi: ${error.message}\n`);
        return EXIT.configuration;
      }
      throw error;
    }
  }
  if (args.command === "run" && args.urls.length === 0 && args.fromUrls.length === 0) {
    io.stderr.write(`navvi: give at least one start URL (or --from-url).\n\n${usage()}`);
    return EXIT.configuration;
  }
  try {
    if (args.command === "mcp") return await mcp(args, io);
    if (args.command === "gateway") return await gateway(args, io);
    if (args.command === "spec") return await spec(args, io);
    if (args.command === "make") return await make(args, io);
    return await execute(args, io);
  } catch (error) {
    if (error instanceof CliError) {
      io.stderr.write(`navvi: ${error.message}\n`);
      return error.code;
    }
    if (error instanceof NeedsHumanError) {
      io.stderr.write(needsHumanBlock(error.token, error.questionsFile, error.message));
      return EXIT.needsHuman;
    }
    if (error instanceof NavviError) {
      io.stderr.write(`navvi: ${error.status}: ${error.message}\n`);
      return exitCodeFor(error.status);
    }
    const missingBrowser = missingBrowserMessage(error, browserPins());
    io.stderr.write(`navvi: ${missingBrowser ?? (error instanceof Error ? (error.stack ?? error.message) : String(error))}\n`);
    return EXIT.short;
  }
}

/**
 * `navvi mcp`: stdout belongs to the protocol from the first byte, so the only
 * thing this prints there is nothing. A grant that is missing or malformed
 * ends here, before a browser or a port exists.
 */
async function mcp(args: CliArgs, io: CliIo): Promise<number> {
  const command = args.mcpCommand;
  if (!command) throw new Error("navvi mcp was parsed without its arguments");
  if (!io.stdin) {
    io.stderr.write("navvi: navvi mcp speaks over stdin and stdout, and this host has no stdin.\n");
    return EXIT.configuration;
  }
  const { GrantError, ProviderError, runMcp } = await import("../src/mcp/index.js");
  try {
    await runMcp({
      allowOrigins: command.allowOrigins,
      allowPrivateHosts: command.allowPrivateHosts,
      browser: command.browser ?? defaultBrowser(io.env),
      provider: command.provider,
      headed: command.headed,
      version: packageVersion(),
      pins: browserPins(),
      stdin: io.stdin,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    return EXIT.ok;
  } catch (error) {
    if (error instanceof GrantError || error instanceof ProviderError) {
      io.stderr.write(`navvi: ${error.message}\n`);
      return EXIT.configuration;
    }
    throw error;
  }
}

/** `navvi gateway`: stdout carries the one line that says where the proxy is. A wrong grant ends here, before a port exists. */
async function gateway(args: CliArgs, io: CliIo): Promise<number> {
  const command = args.gatewayCommand;
  if (!command) throw new Error("navvi gateway was parsed without its arguments");
  const { GrantError, runGateway } = await import("../src/mcp/gateway-command.js");
  try {
    await runGateway({ ...command, stdout: io.stdout });
    return EXIT.ok;
  } catch (error) {
    if (error instanceof GrantError) throw new CliError(error.message);
    throw new CliError(`navvi gateway stopped: ${error instanceof Error ? error.message : String(error)}`, EXIT.short);
  }
}

/**
 * The decider must be usable before the browser opens. A writer is checked the
 * same way, against the flag that selected it; a `model` writer takes either
 * metered key, since that is what the derived writer already does.
 */
function requireBackend(name: ChooserId, io: CliIo, flag: "--chooser" | "--writer"): void {
  if (name === "jev" && !io.env.AI_GATEWAY_API_KEY && !io.env.TYPESAFE_API_KEY) {
    throw new CliError(`${missingCredentialsMessage("jev")} On the command line that is \`--chooser agent\`.`);
  }
  if (name === "model" && !io.env.ANTHROPIC_API_KEY && !(flag === "--writer" && io.env.AI_GATEWAY_API_KEY)) {
    throw new CliError(`${missingCredentialsMessage("model")} On the command line that is \`${flag} agent\`.`);
  }
  if ((name === "claude" || name === "codex") && !findOnPath(name, io.env)) {
    throw new CliError(`${HARNESS_LABEL[name]} is not installed (\`${name}\` not found on PATH). Install it and sign in, set an API key, or use \`${flag} agent\`.`);
  }
}

function chooserFor(sources: SourceSelection, args: CliArgs, io: CliIo, storageDir: string): Chooser {
  requireBackend(sources.decider, io, "--chooser");
  if (sources.writer && sources.writer !== sources.decider) requireBackend(sources.writer, io, "--writer");
  const questionsDir = join(storageDir, "questions");
  let answers: StoredAnswer[] | undefined;
  if (args.answers) {
    const file = resolve(io.cwd, args.answers);
    try {
      answers = loadAnswersFile(file);
    } catch (error) {
      throw new CliError(`--answers ${args.answers}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (args.resume) {
    const file = join(questionsDir, `${args.resume}.json`);
    if (!existsSync(file)) throw new CliError(`--resume ${args.resume}: no parked questions at ${file}`);
    if (!answers) throw new CliError(`--resume ${args.resume} needs --answers <file>`);
    // Answers from earlier parks ride along in the parked file (each tied to the question it answered); the new file wins on conflicts.
    const parked = readQuestionsFile(args.resume, questionsDir);
    answers = mergeAnswers(parked.answered ?? [], answers);
  }
  return createChooser({
    ...sources,
    env: io.env,
    // U7: a Gateway-to-TypeSafe switch is said on this run's stderr, not the process's.
    jev: { warn: (message) => { if (!args.quiet) io.stderr.write(`${message}\n`); } },
    agent: {
      stdin: io.stdin,
      stdout: io.stdout,
      questionsDir,
      ...(args.agentMode ? { mode: args.agentMode } : {}),
      ...(answers ? { answers } : {}),
    },
  });
}

/**
 * U7: said once, to a person at a terminal who has no Jev key: what Jev would
 * do for this run and where the key comes from. Never on a pipe (CI, an agent
 * reading stderr), never under --quiet.
 */
export const JEV_TIP = "tip: with TYPESAFE_API_KEY set, Jev makes these decisions — fast, typed, unattended, a fraction of a cent per run. Get a key at https://typesafe.ai";

/**
 * The short form, appended to the agent announcement when there is no Jev key:
 * the agent is the fallback that asks whoever reads stderr, so that reader --
 * often an agent on a pipe, which never sees the tip -- learns what would
 * answer instead.
 */
export const JEV_POINTER = "with TYPESAFE_API_KEY set, Jev makes these decisions — get a key at https://typesafe.ai";

/**
 * Without --chooser: a key, else the first signed-in CLI (Claude Code, then Codex), else the agent; the choice and its reason go to stderr.
 * U7: an auto-selected Jev names its key, its benefit and who writes the text; without a Jev key a terminal gets the tip.
 */
async function announceChooser(io: CliIo, args: CliArgs): Promise<ChooserId> {
  const resolved = await resolveDefaultChooser(io.env, undefined, args.writer ? { writer: args.writer } : {});
  if (args.quiet) return resolved.name;
  const noJevKey = resolved.name !== "jev" && !io.env.AI_GATEWAY_API_KEY && !io.env.TYPESAFE_API_KEY;
  // Jev is named once: in the agent's own line, else in the terminal tip.
  const pointer = noJevKey && resolved.name === "agent";
  io.stderr.write(`chooser: ${resolved.name} (${resolved.reason})${pointer ? `; ${JEV_POINTER}` : ""}\n`);
  const tty = (io.stderr as NodeJS.WritableStream & { isTTY?: boolean }).isTTY === true;
  if (noJevKey && !pointer && tty) io.stderr.write(`${JEV_TIP}\n`);
  return resolved.name;
}

/**
 * U14: the run's two sources. `--decider` wins over `--chooser`, which still
 * names the decider alone; with neither the probe decides and prints why. The
 * writer is only ever what `--writer` says: unset leaves it derived inside
 * `createChooser`, so a run with no new flag behaves exactly as before and
 * prints exactly the same line.
 */
async function resolveCliSources(args: CliArgs, io: CliIo): Promise<SourceSelection> {
  const decider = args.decider ?? args.chooser ?? (await announceChooser(io, args));
  const sources: SourceSelection = { decider };
  if (args.writer) {
    sources.writer = args.writer;
    if (!args.quiet) io.stderr.write(`writer: ${args.writer} (--writer)\n`);
  }
  if (args.deciderTransport) sources.deciderTransport = args.deciderTransport;
  return sources;
}

// ------------------------------------------------------- spec and heuristics

/** `--rubric id=rule` and `--rubrics-file`: a case's domain knowledge, carried verbatim into the spec. */
function collectRubrics(args: CliArgs, io: CliIo): Rubric[] {
  const rubrics: Rubric[] = [];
  if (args.rubricsFile) {
    const file = resolve(io.cwd, args.rubricsFile);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      throw new CliError(`--rubrics-file ${args.rubricsFile}: ${error instanceof Error ? error.message : "cannot read the file"}`);
    }
    const source = args.rubricsFile;
    if (Array.isArray(parsed)) {
      for (const entry of parsed) {
        const result = RubricSchema.safeParse({ source, ...(typeof entry === "object" && entry !== null ? entry : {}) });
        if (!result.success) throw new CliError(`--rubrics-file ${args.rubricsFile}: ${result.error.issues.map((i) => i.message).join("; ")}`);
        rubrics.push(result.data);
      }
    } else if (typeof parsed === "object" && parsed !== null) {
      for (const [id, rule] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof rule !== "string") throw new CliError(`--rubrics-file ${args.rubricsFile}: rubric "${id}" is not a string`);
        rubrics.push({ id, rule, source });
      }
    } else {
      throw new CliError(`--rubrics-file ${args.rubricsFile} must be a JSON object of id -> rule, or an array of {id, rule}`);
    }
  }
  for (const raw of args.rubrics) {
    const eq = raw.indexOf("=");
    if (eq <= 0) throw new CliError(`--rubric must be "id=rule", got ${JSON.stringify(raw)}`);
    rubrics.push({ id: raw.slice(0, eq).trim(), rule: raw.slice(eq + 1).trim(), source: "--rubric" });
  }
  const ids = new Set<string>();
  for (const rubric of rubrics) {
    if (ids.has(rubric.id)) throw new CliError(`rubric "${rubric.id}" is given twice`);
    ids.add(rubric.id);
  }
  return rubrics;
}

/**
 * U1: `navvi spec "<brief>"`. Reads no page. Exit 0 with a spec whose open
 * questions are part of the data — an unanswered question is the artifact
 * working, not the command failing.
 */
async function spec(args: CliArgs, io: CliIo): Promise<number> {
  const brief = args.prompt;
  if (!brief) throw new CliError(`give a brief: navvi spec "what you want scraped".`);
  const rubrics = collectRubrics(args, io);
  const sources = await resolveCliSources(args, io);
  const chooser = chooserFor(sources, args, io, resolve(io.cwd, args.storage));
  let result;
  try {
    result = await briefToSpec(brief, chooser, { rubrics });
  } catch (error) {
    if (error instanceof SpecParseError) throw new CliError(error.message, EXIT.short);
    throw error;
  }
  const text = JSON.stringify(result, null, args.json ? 0 : 2) + "\n";
  let dataLine: string;
  if (args.out) {
    const file = resolve(io.cwd, args.out);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    dataLine = `spec -> ${file}`;
  } else {
    io.stdout.write(text);
    dataLine = "spec on stdout";
  }
  if (!args.quiet) io.stderr.write(specBlock(result, dataLine));
  return EXIT.ok;
}

/**
 * U11: `navvi make`. The driver, and the only command that writes a directory
 * rather than a file.
 *
 * The chooser is built lazily. `briefToSpec` is the one model call in the whole
 * pipeline, and a resume — the plan's second transcript — never reaches it, so
 * building a chooser up front would make `navvi make --work …` refuse to run
 * for want of a credential it was never going to spend. The page driver is
 * lazy for the same reason one layer down: the plan's first transcript ends
 * *"nothing has opened a browser"*, and that is true here because nothing asked
 * `openPages` for one.
 */
async function make(args: CliArgs, io: CliIo): Promise<number> {
  if (!args.work) throw new CliError(`give a work directory: navvi make "<brief>" --work work/<case>`);
  const storageDir = resolve(io.cwd, args.storage);
  const rubrics = collectRubrics(args, io);

  let chooser: Chooser | undefined;
  const result = await runMake(
    {
      work: resolve(io.cwd, args.work),
      ...(args.prompt === undefined ? {} : { brief: args.prompt }),
      rubrics,
      answers: args.answer,
      urls: args.urls,
      fromUrls: args.fromUrls,
      allowPrivateHosts: args.allowPrivateHosts,
      ...(args.sample === undefined ? {} : { sampleSize: args.sample }),
      ...(args.replays === undefined ? {} : { replays: args.replays }),
      offline: args.offline,
      force: args.force,
    },
    {
      report: (text) => {
        if (!args.quiet) io.stderr.write(text);
      },
      ...(args.offline ? {} : { openPages: () => openPages({ browser: args.browser ?? defaultBrowser(io.env), headed: args.headed, storageDir, ...(args.settleCapMs === undefined ? {} : { settleCapMs: args.settleCapMs }) }) }),
      // Resolved, announced and credential-checked only if a brief actually
      // has to be compiled. A resume never gets here.
      openChooser: async () => {
        chooser ??= chooserFor(await resolveCliSources(args, io), args, io, storageDir);
        return chooser;
      },
    },
  );

  const exit = exitForMake(result.status, result.runStatus);
  if (!args.quiet) {
    if (result.stoppedAt && result.because) io.stderr.write(makeStop(result.stoppedAt, result.because, exit));
    io.stderr.write(makeStatus(result.status, exit, result.status === "unavailable" ? result.runStatus : undefined));
  }
  return exit;
}

/** `make`'s own vocabulary, mapped onto the process exit codes this file owns. */
function exitForMake(status: MakeStatus, runStatus?: RunStatus): number {
  switch (status) {
    case "delivered":
      return EXIT.ok;
    case "needs_answers":
      return EXIT.needsHuman;
    case "configuration":
      return EXIT.configuration;
    case "short":
      return EXIT.short;
    case "unavailable":
      return exitCodeFor(runStatus ?? "model_unavailable");
  }
}

/** U8b: `navvi heuristics [<id>]`. The bank, inspectable without reading code. */
function heuristics(args: CliArgs, io: CliIo): number {
  const overrides: Overrides = {};
  const view = bank(overrides);
  // The optional positional is the heuristic id, which the parser puts where a prompt would go.
  const id = args.prompt;
  if (args.json) {
    const entries = (id === undefined ? view.list() : [view.get(id)]).map(({ heuristic, override }) => ({
      id: heuristic.id,
      title: heuristic.title,
      stage: heuristic.stage,
      decides: heuristic.decides,
      encounter: heuristic.encounter,
      observation: heuristic.jsonSchema,
      ...(override ? { override } : {}),
    }));
    io.stdout.write(JSON.stringify(entries, null, 2) + "\n");
    return EXIT.ok;
  }
  io.stdout.write(id === undefined ? heuristicsBlock(view.list()) : heuristicBlock(view.get(id)));
  return EXIT.ok;
}

async function execute(args: CliArgs, io: CliIo): Promise<number> {
  const storageDir = resolve(io.cwd, args.storage);
  let notify: Notifier;
  try {
    notify = createNotifier(args.notify, io.env, { stderr: io.stderr, fetch: io.fetch });
  } catch (error) {
    if (error instanceof NotifyConfigurationError) throw new CliError(error.message);
    throw error;
  }
  const secrets = await collectSecrets(args, io);
  if (!args.prompt && !(args.mode && args.fields && args.fields.length > 0)) throw new CliError("give a prompt, or both --mode and --fields.");
  if (args.prompt && !(args.mode && args.fields && args.fields.length > 0) && Object.keys(secrets).length === 0 && !args.profile) {
    await refuseGoneStartUrls(args, io);
  }
  // Resolved once here and passed in the input: run() never re-resolves differently.
  const sources = await resolveCliSources(args, io);
  const chooser = chooserFor(sources, args, io, storageDir);
  const input = rawInput(args, io, secrets, sources);

  const rubrics = collectRubrics(args, io);
  const work = args.work === undefined ? undefined : workWriter(resolve(io.cwd, args.work));

  const storage = await openStorage(storageDir);
  const deps: CrawlDeps = {
    chooser,
    actor: storage.actor,
    notify,
    attended: args.headed,
    storageDir,
    env: io.env,
    ...(rubrics.length === 0 ? {} : { rubrics }),
    ...(work === undefined ? {} : { onCompiled: work.onCompiled }),
  };
  const runFn = io.run ?? runNavvi;
  let summary: RunSummary;
  let rows: Row[];
  try {
    summary = await runFn(input, deps);
    rows = await storage.items();
  } finally {
    await storage.dispose();
  }

  const format: OutputFormat = args.csv || args.out?.toLowerCase().endsWith(".csv") ? "csv" : args.json ? "json-compact" : "json";
  const text = formatRows(rows, format);
  let dataLine = "";
  if (summary.status === "needs_human") {
    // A parked run has no data yet; stdout stays clean for the agent reading the instructions.
  } else if (args.out) {
    const file = resolve(io.cwd, args.out);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    dataLine = `data: ${rows.length} records -> ${file}`;
  } else {
    io.stdout.write(text);
    dataLine = `data: ${rows.length} records on stdout`;
  }

  if (work !== undefined && !args.quiet) io.stderr.write(work.report());
  if (summary.status === "needs_human") {
    io.stderr.write(needsHumanBlock(summary.needsHuman?.token, summary.needsHuman?.questionsFile, summary.message));
    await notify(`navvi needs answers: ${summary.needsHuman?.questionsFile ?? "questions parked"} (token ${summary.needsHuman?.token ?? "?"})`).catch(() => undefined);
  } else if (!args.quiet) {
    io.stderr.write(summaryBlock(summary, dataLine));
  }
  return exitCodeFor(summary.status);
}

// ---------------------------------------------------------------- --work

/**
 * U5: the plain command's `--work <dir>`. Each template the crawl compiles is
 * written as `navvi make` would write it (`writeCompiledTemplate`); the first
 * into `<dir>` itself, which is the one-template run this flag is for, and any
 * further template into `<dir>/<template>` so two page shapes never overwrite
 * each other's scraper.
 */
function workWriter(dir: string): { onCompiled: (compiled: CompiledTemplate) => void; report: () => string } {
  const written: WrittenArtifacts[] = [];
  const homes = new Map<string, string>();
  return {
    onCompiled(compiled) {
      let home = homes.get(compiled.templateKey);
      if (home === undefined) {
        home = homes.size === 0 ? dir : join(dir, compiled.templateKey.replace(/[^A-Za-z0-9._-]+/g, "_"));
        homes.set(compiled.templateKey, home);
      }
      const result = writeCompiledTemplate(home, compiled);
      const at = written.findIndex((entry) => entry.templateKey === result.templateKey);
      if (at >= 0) written[at] = result;
      else written.push(result);
    },
    report() {
      if (written.length === 0) return `navvi: work ${dir} — nothing compiled this run (a cached scraper was replayed), so nothing was written; --force-recompile compiles and writes it\n`;
      return written.map(workBlock).join("");
    },
  };
}

// ---------------------------------------------------------------- process entry

function invokedDirectly(): boolean {
  const script = process.argv[1];
  if (!script) return false;
  try {
    return pathToFileURL(realpathSync(script)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  // stdout carries data (and agent question batches) only: Crawlee's INFO lines and any console.log go to stderr.
  crawleeLog.setLevel(process.env.NAVVI_LOG === "debug" ? LogLevel.DEBUG : LogLevel.WARNING);
  console.log = (...parts: unknown[]) => console.error(...parts);
  const code = await main(process.argv.slice(2), { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, env: process.env, cwd: process.cwd(), fetch: globalThis.fetch });
  process.stdout.write("", () => process.exit(code));
}
