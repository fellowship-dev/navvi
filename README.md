<p align="center">
  <img src="https://raw.githubusercontent.com/fellowship-dev/navvi/main/docs/navvi-logo.png" alt="Navvi fairy sticker" width="160" />
</p>

<h1 align="center">Navvi</h1>

<p align="center"><strong>Give it to your agent. Get a scraper you can run forever.</strong></p>

<p align="center">
  <a href="https://www.npmjs.com/package/navvi"><img src="https://img.shields.io/npm/v/navvi" alt="npm version" /></a>
  <a href="https://github.com/fellowship-dev/navvi/actions/workflows/ci.yml"><img src="https://github.com/fellowship-dev/navvi/actions/workflows/ci.yml/badge.svg" alt="Tests" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/fellowship-dev/navvi" alt="MIT license" /></a>
</p>

<p align="center"><a href="#install">Install</a> · <a href="#why-use-jev">Why Jev</a> · <a href="#how-it-works">How it works</a> · <a href="#give-it-to-your-agent">For agents</a> · <a href="#choosers">Choosers</a></p>

- **Your agent asks in plain words.** `navvi "extract the title, price and availability" <url>`.
- **Navvi compiles a scraper, fast and accurately.** Code finds the candidates on the
  page; a model only *picks* among them. With [Jev](#why-use-jev) those picks are
  typed, cheap and [several times faster than Haiku](#why-use-jev).
- **Re-runs make zero LLM calls.** The compiled scraper is a JSON file of selectors
  and fingerprints. Run it in cron, in CI, on Apify.
- **It heals itself when the site changes.** A field that moved is found again and
  the scraper is updated; a redesign is reported, never guessed.

![Compile a Hacker News scraper with Jev, re-run it with zero LLM calls, self-heal after a redesign](docs/product-hn.gif)

## Why use Jev

A scraper compiler makes a lot of small decisions: which element is the price,
which control to click next, is the search done. Navvi never asks a model to write
a selector or code; it enumerates the options and asks for a pick. That is exactly
the shape [Jev](https://typesafe.ai) is built for.

![The same 19 real navigation decisions, Jev versus Haiku](docs/decisions-race.gif)

The same 19 questions navvi asked while compiling a Hacker News search, asked again
of each backend, one after another, median of three runs:

| Who decides | Time for 19 decisions | Jev is | Matched the reference |
| --- | --- | --- | --- |
| **Jev** (TypeSafe API) | **3.5 s** | — | 19/19 |
| Claude Haiku 4.5 over the API (AI Gateway) | 12.6 s | **3.6× faster** | 19/19 |
| Claude Haiku through Claude Code — navvi's default without a key | 31–38 s | **8–11× faster** | 19/19 |

Same answers, a fraction of the wait. The Claude Code row is already the fast
version: navvi now runs it without extended thinking, which took it from 91.6 s to
31–38 s with the same 19/19 (two sets of runs the same day; Claude Code's time varies).

![Jev versus Haiku through Claude Code on the same 19 decisions](docs/decisions-race-claude-code.gif) Method, every batch's
latency and the captured questions:
[`decisions-race-provenance.json`](docs/decisions-race-provenance.json) (the video, an earlier set of runs: 3.2 s against 11.0 s)
and [`decisions-race-claude-code.json`](docs/decisions-race-claude-code.json) (the
table). One task and one network location: a measurement, not a benchmark.

Turning it on is one environment variable. With `TYPESAFE_API_KEY` (or
`AI_GATEWAY_API_KEY`) set, navvi picks Jev by itself and says so:

```
chooser: jev (TYPESAFE_API_KEY found — fast typed decisions; text questions go to claude)
```

Jev picks; it does not write. The one or two free-text questions in a run (reading
your prompt, the words to type into a search box) go to a signed-in Claude Code or
Codex on your subscription, or to `ANTHROPIC_API_KEY`. Get a key at
[typesafe.ai](https://typesafe.ai).

## Install

Node 22+.

```bash
npm install -g navvi
npx camoufox-js@0.12.0 fetch
navvi "Extract the book title, price and availability" \
  https://books.toscrape.com/catalogue/a-light-in-the-attic_1000/index.html --out books.json
```

Run the same command again, or point it at another page of the same kind
(`…/sharp-objects_997/index.html`): the saved scraper answers with zero model calls.

Camoufox is the default browser, and the second line downloads it (about 2.5 GB
on disk on Linux). To use Chromium instead, download it and pass `--browser chromium`:

```bash
npx playwright@1.60.0 install chromium
navvi "Extract the book title, price and availability" \
  https://books.toscrape.com/catalogue/a-light-in-the-attic_1000/index.html --browser chromium --out books.json
```

`export NAVVI_BROWSER=chromium` makes the same choice for every run in that shell. Keep the
versions in both download commands: without one, `npx` takes the newest release,
and navvi does not look for the browser build that release downloads. When the
browser is missing, navvi's error is one line that names the pinned download command.

npm 12 may report that it blocked the install scripts of navvi and agent-browser.
Leave them blocked: the pinned commands download the browsers, and agent-browser
finds the program in its own package when it runs. The Chromium download may also
print a Playwright warning about project dependencies. The download goes on.

No key and no signed-in CLI? `--decider agent` makes your coding agent answer the
questions itself — see [Give it to your agent](#give-it-to-your-agent).

From source: `git clone https://github.com/fellowship-dev/navvi.git && cd navvi && NAVVI_SKIP_BROWSER_DOWNLOAD=1 npm ci && npx playwright install chromium && npm run build`, then `node dist/bin/cli.js … --browser chromium`. Inside the repository `npx playwright` is the pinned one.

## What you get

- **Records** on stdout or `--out data.json|data.csv`, one object per item with a `_source` URL (the page it was read on) and a `_startUrl` (the start URL that produced it).
- **A scraper you can commit**: `storage/key_value_stores/scraper-cache/<key>.json`.
  The rest of `storage/` holds browser profiles with live sessions; keep it private.
- **A summary on stderr** saying who answered what:

  ```
  navvi: status succeeded
    items 2  pages 2  templates 1  cache hit no
    decider jev: 3 decisions, 10115 input tokens, 7.3s waiting, $0.0004
    writer claude: 1 text question, 18709 input tokens, 7.7s waiting, $0.0000
    healing events 0  unmapped candidates 0  unhealed 0
    data: 2 records on stdout
  ```

- **A run report that accounts for every page.** The run summary (the `SUMMARY`
  record on Apify) counts the pages that gave no row instead of healing them, each
  with the first 50 URLs, and a key appears only when it is non-zero:

  ```json
  {
    "status": "succeeded",
    "items": 918,
    "pages": 1000,
    "unhealed": 0,
    "blockedPages": 3,
    "deadPages": { "count": 41, "urls": ["https://example.com/p/retired-item"] },
    "transientPages": { "count": 2, "urls": ["…"] },
    "unsettledPages": { "count": 1, "urls": ["…"] },
    "noPayloadPages": { "count": 4, "urls": ["…"] },
    "emptyListings": { "count": 12, "urls": ["https://example.com/search?q=…"] },
    "offTemplate": { "count": 5, "urls": ["https://example.com/category/…"] },
    "optionalDrift": [{ "field": "listPrice", "pages": 610, "filled": 308 }]
  }
  ```

  `blockedPages` is a bot challenge (the first is kept as `BLOCKED_PAGE`, with a
  screenshot); `deadPages` answered 404/410 or redirected off the template;
  `transientPages` still answered 5xx after a retry; `unsettledPages` never
  settled past a weak challenge reading; `noPayloadPages` never received the data
  the page loads for itself; `emptyListings` are searches that found nothing;
  `offTemplate` are start URLs a pinned scraper does not match, never compiled;
  `optionalDrift` is an optional field filled on some pages and empty on others.

- **Typed values when you ask**: `--fields name,price:money,stock:boolean` reads
  `$ 6.990` as `6990` and `Agotado` as `false`; a value that does not coerce is `null`.
- **A URL list as input**: `--from-url <url>` fetches the pages to scrape from an
  endpoint (newline text or JSON), so a backend can feed the daily list.
- **Optional fields** (Apify actor input): a field declared
  `"optional": true` may be empty on a healthy page, such as a list price that
  exists only during a discount; replay never heals its nulls.

## How it works

One compiler, cheapest evidence first. For each kind of page (a URL template):

```mermaid
flowchart LR
  A[declared data<br/>JSON-LD, meta] --> B[the page's own<br/>JSON payloads]
  B --> C[DOM candidates<br/>a model picks]
  C --> D[gate + determinism]
  D --> E[scraper.json]
```

1. **Tier 1 — what the page declares.** JSON-LD and meta tags, read with one plain
   request. No browser, no model.
2. **Tier 2 — what the page fetches.** The JSON payloads the page loads for itself,
   bound only when a payload is provably about *this* page, and never two fields
   to one path.
3. **Tier 3 — the DOM.** Code enumerates candidate elements; the chooser picks one
   per field. Only the fields tiers 1–2 could not cover are asked.
4. **Close calls are questions, not guesses.** When two readings compete, the
   chooser is asked once, with your rules (`--rubric`) in the question, and the
   answer is recorded with who gave it.
5. **Replay makes no model calls.** Each field carries fingerprints; when one stops
   matching, only that field is re-decided and the scraper is updated.

### Audit a compile: `--work`

Add `--work <dir>` and the compile writes every step as a file you can read, edit
and re-run from — the spec, the sample, what each tier found, why each field was
bound (`rationale.md`), and a scorecard:

```bash
navvi "Extract the book title, price and availability" <url> <url> --work work/books
```

`navvi make "<brief>" <url...> --work <dir>` is the same pipeline as a resumable
driver: each stage re-runs only when the bytes it read changed, a hand-edited
artifact is never overwritten without `--force`, and open questions stop the run
with exit 3 until you `--answer` them. Both write the same `scraper.json` for a
record page.

## Give it to your agent

Copy [`SKILL.md`](SKILL.md) into your agent's skills (for Claude Code:
`.claude/skills/navvi/SKILL.md`). It tells the agent when to reach for navvi
instead of writing Playwright, the one command, how to answer questions itself
with no key (`--decider agent`, over stdio or with `--agent-mode file` and
`--resume`), and what each exit code means. [`llms.txt`](llms.txt) indexes the rest.

## MCP server

`navvi mcp` is an MCP server over stdio for an agent that needs to read web
pages. It has one tool, and it reaches only the origins you start it with.

`navvi mcp` is not on npm yet: it needs the next release, 3.1.0. To try it now,
run it from a checkout of `main`, with Node 22+:

```bash
git clone https://github.com/fellowship-dev/navvi.git && cd navvi
NAVVI_SKIP_BROWSER_DOWNLOAD=1 npm ci && npm run build
npx camoufox-js@0.12.0 fetch
node dist/bin/cli.js mcp --provider local-process --allow-origin https://example.com
```

Once 3.1.0 is on npm, `npm install -g navvi` replaces the checkout and the build,
and `navvi` replaces `node dist/bin/cli.js` here and
`node /absolute/path/to/navvi/dist/bin/cli.js` below.

In an MCP client's configuration:

```json
{
  "mcpServers": {
    "navvi": {
      "command": "node",
      "args": ["/absolute/path/to/navvi/dist/bin/cli.js", "mcp", "--provider", "local-process", "--allow-origin", "https://example.com", "--allow-origin", "https://docs.example.com"]
    }
  }
}
```

Replace `/absolute/path/to/navvi` with your checkout's absolute path. If the
client cannot find `node`, set `command` to the absolute path that
`command -v node` prints in your shell.

For Chromium, run `npx playwright@1.60.0 install chromium` in place of the Camoufox
download above and add `"--browser", "chromium"` to `args`. To read a site
running at `http://127.0.0.1:3000` with Chromium, replace `args` with:

```json
["/absolute/path/to/navvi/dist/bin/cli.js", "mcp", "--provider", "local-process", "--browser", "chromium", "--allow-origin", "http://127.0.0.1:3000", "--allow-private-host", "127.0.0.1"]
```

A server that started writes one line to
stderr, such as `navvi mcp: camoufox from local-process, granted https://example.com`.
The browser starts with the first `read`, so that one can take longer than the next.

**The tool.** `navigate` takes an `operation` and nothing that can carry code.
A field it does not have, such as `script` or `selector`, is an input error and
nothing is read:

| `operation` | Input | Result |
|---|---|---|
| `read` | `url` | The page's title, its visible text and its links. Each link has a `ref`, its address and whether the grant covers it. |
| `follow` | `ref` | The same, for a link of the page last read. A ref from an older page is refused. Refs still work after an address or a link was refused before it was opened. After a page that redirected out of the grant they do not: read again. |
| `close` | | Ends the browser session and returns a `receipt`: who ended it, when, why, and what became of the browser. With no session open there is nothing to end and no receipt. The next `read` starts a new one. |

There is no tool that runs a script, evaluates JavaScript, takes a shell command
or takes a selector, and no tool the client does not see. The server reads each
page's text, its links and the fields of `page` that come from the document with one
script of its own, the same for every page. The `X-Robots-Tag` header is read from
the document's response, as the browser reported it. In
the Chromium it starts, another reads the error code from Chromium's own error
page, which no site writes. In Chromium a fixed script also notes the origin of
each WebSocket a page or a frame opens, because agent-browser does not list those among a page's requests.

**What a page says about itself.** `read` and `follow` also return it, in
`page`, as the page gives it: nothing is judged, and no address in it is requested.

```json
"page": {
  "language": "en",
  "canonical": ["https://example.com/ferry"],
  "robotsTag": ["noindex, follow"],
  "robotsHeader": "noarchive",
  "alternates": [{ "language": "es", "url": "https://example.com/es/ferry" }],
  "headings": [{ "level": 1, "text": "Ferry times" }, { "level": 2, "text": "Summer" }],
  "words": 132
}
```

| Field | What it holds | Limit |
|---|---|---|
| `language` | The `lang` of the `<html>` tag. | 2,000 characters |
| `canonical` | The address of every `<link rel="canonical">`, resolved against the page. | 100, each 2,000 characters |
| `robotsTag` | The content of every `<meta name="robots">`. A tag for one crawler, such as `googlebot`, is not read. | 100, each 2,000 characters |
| `robotsHeader` | The `X-Robots-Tag` header of the page's response. `unknown` when the browser did not say which response the page came from, and with agent-browser also when it may have left headers out: that response has about 16 KB of them or more, a header name of 256 bytes or more, or, with no robots header in sight, a header without a value. | 2,000 characters |
| `alternates` | The language and address of every `<link rel="alternate" hreflang>`. | 100, each value 2,000 characters |
| `headings` | Level and text of each `h1`, `h2` and `h3` that is rendered and has text. | 100, each 200 characters |
| `words` | The words of the whole visible text, menus and footers included, separated by white space, counted before the text is cut. | |

A field the page does not state, or leaves empty, is absent. A tag the page has
twice is there twice. `page` as a whole is held to 20,000 characters of
compact JSON, filled in this order: robots header, language, canonical
addresses, robots tag, headings, alternates; the word count does not count
against that room. When something was over a
limit, `cut` in `page` says what, also when a whole field was left out. That does not change the outcome, which is about the page's text and links.
When `page` itself is missing from a page that was read, it could not be read.

**The provider.** `--provider` says where the browser runs, and it is
required: there is no default provider and no fallback to another one. Two are
built in:

| `--provider` | Where the browser runs | What holds the grant |
|---|---|---|
| `local-process` | On this machine: a browser the server starts and ends itself. | The proxy inside this server. |
| `pylot:cloudflare/<recipe>` | In a box of [Pylot](https://github.com/fellowship-dev/pylot-devboxes), our devbox tool, started for the session; `close` asks Pylot to stop it and reports whether Pylot confirmed that. | The same proxy, inside a `navvi mcp` that runs in the box beside the browser. This server relays the tool to it. |

From the checkout built above:

```bash
node dist/bin/cli.js mcp --provider pylot:cloudflare/my-browser-recipe --allow-origin https://example.com
```

Replace `my-browser-recipe` with the name of your Pylot browser recipe.

`pylot` needs the `pylot` command on this machine and a browser recipe of your
Pylot Worker that declares a preview port and holds no credentials; the route
and the recipe are always written out. The tool, the grant and the outcomes below are the same. What differs:

- The first `read` that is not refused waits for the box, about four minutes. An MCP client gives
  a tool call a time limit, often 60 seconds: raise it to ten minutes for this
  provider. A client that gives up early gets its own timeout; the server goes
  on starting the same box and answers a later read from it.
- The session ends when the box's lease does. A `close` asks Pylot to stop
  the box, and its receipt is written from Pylot's own record: `browser` is
  `ended` only when that record confirms the stop, and `unknown` otherwise.
- The grant holds the browser in the box, not the box: anything else in it has
  open outbound access.

[docs/providers.md](docs/providers.md) is the contract every provider meets,
with [what `pylot` does at each step and what it does not hold](docs/providers.md#the-pylot-provider),
and says how navvi attaches to a browser it did not start and when it refuses
to.

**The grant.** `--allow-origin` takes an exact origin: scheme, host and port.
`https://example.com` does not cover `http://example.com`,
`https://www.example.com` or `https://example.com:8443`. Repeat the flag for
more origins. There is no pattern and no default: without an origin the server
does not start. The grant is fixed while the server runs: to change it, change
the flags and restart the server. A local or private origin also needs
`--allow-private-host <host>`, for example
`--allow-origin http://127.0.0.1:3000 --allow-private-host 127.0.0.1`.

The browser's only route is a proxy inside the server. A request to any other
origin is answered there and never sent: an address you ask for, a link, a
redirect, a frame, an image, a script's `fetch`, a WebSocket, a service worker.
A granted name that resolves to a private address is refused too, unless
`--allow-private-host` names it. An https request reaches the proxy as a tunnel
to a host and a port, and the first byte sent through it says whether it is TLS:
a grant for `http` does not open `https` on the same host and port, nor the
reverse. In that one case the proxy has already connected to the port, which the
other grant allows, and it closes the connection without passing anything on. A
new tunnel is closed when its first byte has not come within 30 seconds; once it
is in use it has no such limit.

**Certificates.** An https page is read only when the browser accepts its
certificate. Otherwise the result is `blocked`, and `reason` carries the
browser's own error when it reports one: `ERR_CERT_AUTHORITY_INVALID` (Chromium) or
`SEC_ERROR_UNKNOWN_ISSUER` (Camoufox) for an authority it does not trust,
`ERR_CERT_COMMON_NAME_INVALID` or `SSL_ERROR_BAD_CERT_DOMAIN` for a certificate
of another name. No option turns this check off. To read pages under a company's
own authority, the browser has to find that authority where it looks:

| | Chromium | Camoufox |
|---|---|---|
| macOS | The system keychain | The system keychain |
| Linux | The certificate database in your home, `~/.pki/nssdb`, the one a Chromium you start yourself uses. Its certificates, not its private keys or modules, are copied when the browser starts (`certutil -d sql:$HOME/.pki/nssdb -A -t "C,," -n <name> -i <file>`) | Its own folder only: a [Firefox policy](https://mozilla.github.io/policy-templates/#certificates--install) with `Certificates.Install` in `distribution/policies.json` under the folder `npx camoufox-js@0.12.0 path` prints. A new download of Camoufox may remove it |

On Linux neither browser reads the system's list in `/etc/ssl/certs`, and
Camoufox does not read `~/.pki/nssdb` or a policy in `/etc/firefox`.

A page's text is taken once the page has loaded and the browser has asked the
proxy for nothing new for half a second; a page that keeps asking is read
anyway after three seconds. What a page asks for as it loads, or right after,
is then part of the result. When a page sends the tab to another page, what
happens depends on what drives the browser. Playwright, which drives Camoufox,
reads that page once it has loaded too, and says `blocked` when it has not
loaded ten seconds after the read began to wait for it. agent-browser, which
drives the Chromium the server starts, reads what the tab shows after the quiet
half second. When that is the page the tab was sent to, the result is `partial`
because that page's status is not known; when that page is slow to come, the
tab may still show the page that sent it, and the result is about that page.

**The outcome.** Every result carries `outcome` and `source`, the address it is about:

| `outcome` | Meaning |
|---|---|
| `complete` | The page loaded with a status below 400, has visible text, neither its text nor its links were cut, and no request the page or its frames made while it was read was refused, failed or went unanswered. `close` also answers `complete`. |
| `partial` | The page loaded, but the capture is not all of it: no visible text, a part of the page came from an origin outside the grant or from a granted name that resolves to a private address or does not resolve within ten seconds, a part from a granted origin did not come, or the text (20,000 characters), the links (200) or a link's text (200 characters) were cut, or the browser did not report the page's status. `reason` says which. `refused` lists the origins outside the grant; a granted name that was refused, or did not resolve, is named in `reason`. |
| `denied` | The address, the link or a redirect is outside the grant, or the page sent the tab there itself with a refresh, a script or a form. `reason` names the origin. Nothing was sent there. `granted` lists what is allowed. A `ref` that is not a link of the page last read is `denied` too. |
| `blocked` | The page did not load, answered with an error status, or the browser could not start. `reason` says which. When the browser failed, the server ends the session and the result carries its `receipt`. |

The rule for a part from a granted origin is the same on every read. The instant
the text is taken is when navvi, after that quiet half second, asks the browser
for it. Every request sent before that instant, since the page's document was
asked for, is looked at as it stood then:

| `reason` says | The request |
|---|---|
| `had not answered` | No headers of an answer had come. |
| `answered with status 503` | The answer was 500 or more. 502 can also be the proxy's own, for a site it could not reach. |
| `failed` | It ended with an error, before or after the headers came. |

Each origin is named once, with what became of its parts. What is sent or
answered after the instant changes nothing. It makes no difference what the part
was: a script that writes the text and a beacon that counts visits are both
parts the page asked for. So a page whose data takes longer than the quiet half
second is `partial`, and so is one that always keeps a request waiting for news.

An answer below 500, "not found" included, is an answer. So are an answer
without a body, a stream that stays open, and a video the browser stopped loading. Chromium withholds a page
of another origin that comes in place of a picture or a script, a "not found"
page for one, and reports an error, so there it counts as `failed`.

Not seen: a WebSocket that fails, what a worker asks for, an answer that had
begun and was still coming, and in Camoufox a `fetch` whose answer came from
another origin that does not allow the page to read it. A request that the page
before sends in the moment between asking for the new page and leaving may be
counted with the new one.

**The browser.** Camoufox by default, Chromium with `--browser chromium` or
`NAVVI_BROWSER=chromium`, downloaded with the same commands as in
[Install](#install). The Chromium the server starts is driven by
[agent-browser](https://github.com/vercel-labs/agent-browser); agent-browser does
not drive Camoufox, so Playwright reads the page there. Visible text is what the
page's body renders, and a link is a rendered `<a href>` with an http or https
address, in document order, in both browsers. Camoufox starts without the ad
blocker it bundles: in a browser's first seconds the blocker held a page's
requests, and a page was read before they were sent. `--headed` shows the window
with `local-process`; a provider that runs the browser on another machine refuses it.

**What it does not do.** It does not sign in, fill forms, click, download or
upload. A service worker's requests are held to the grant like any other, but a
refused one may be missing from `refused`. A request a page makes later than
that half second is refused like any other and may be missing from the result. The grant covers HTTP, HTTPS and WebSocket requests. WebRTC is held by
browser settings, not by the proxy: the server starts its browsers with them,
and no test sends WebRTC traffic. The browser's own DNS lookups are not filtered. Another program on the
same machine can use the proxy port while the server runs, and reaches only the
granted origins through it. Everything a page says is untrusted, `page` included: a page can
alter what it reports about itself. The tool returns it as data,
and what your agent does with it is your agent's policy.

## Choosers

Navvi asks two kinds of question. The **decider** answers the picks (which
candidate, yes/no, a score); the **writer** answers free text.

| `--decider` | Who answers | Needs | Writes text |
| --- | --- | --- | :-: |
| `jev` | Jev by TypeSafe | `TYPESAFE_API_KEY` or `AI_GATEWAY_API_KEY` | no — hands text to the writer |
| `claude` | Claude Code on your subscription | `claude` installed and signed in | yes |
| `codex` | Codex on your subscription | `codex` installed and signed in | yes |
| `model` | Any AI SDK model | `ANTHROPIC_API_KEY`, or the Gateway | yes |
| `agent` | Your coding agent, over stdio | nothing | yes |

**Default order**: a Jev key → Jev; else `ANTHROPIC_API_KEY` → `model`; else a
signed-in Claude Code, then Codex; else `agent`. The choice and its reason print
on stderr.

**Jev's writer** is, in order: a signed-in `claude`, then `codex`, then a metered
key (`ANTHROPIC_API_KEY`, then the Gateway). A CLI that is signed out or times out
hands over to the next CLI; it never quietly starts spending on an API.
`--writer` pins it.

**Jev's transport**: with both keys set it goes over the Gateway and falls back to
the TypeSafe API if the Gateway is unavailable, saying so in the summary.
`--decider-transport gateway|typesafe` pins it and turns the fallback off.

`--chooser <name>` still works and means `--decider <name>`.
`NAVVI_CLAUDE_MODEL` (default `haiku`) and `NAVVI_CODEX_MODEL` pick the CLI model;
`NAVVI_CLI_TIMEOUT_MS` raises the CLI wait on a slow machine.

## Exit codes

| Exit | Status | What to do |
| --- | --- | --- |
| 0 | `succeeded` (`make`: `delivered`) | Use the data |
| 1 | `no_items_found`, `drift`, `blocked_*` (`make`: `short`) | Read stderr; a redesign needs a new prompt, a login needs `--profile local` |
| 1 | `partial` | Rows were written, but a requested field was never bound and is null on every row; the status line names it (`fields not found: …`). Rephrase the field or pass `--fields`, then `--force-recompile` |
| 2 | configuration error | Fix the flag; the message names what is missing |
| 3 | `needs_human` (`make`: `needs_answers`) | Answer the parked questions and `--resume`, or `--answer` |
| 4 | `budget_exhausted`, `model_unavailable`, `charge_limit` | Retry later, raise the cap, or switch chooser |

## Limits

- Heals a moved field or a renamed button; reports a redesign as `drift` rather
  than guessing.
- No captcha solving. `--headed` hands a challenge to the person at the keyboard.
- Logins use `--profile local`; secrets come from `NAVVI_SECRET_<NAME>`,
  `--secrets-file`, a TTY prompt or a sealed bundle — never the command line, a
  question, a log or the scraper JSON.
- The run stays on the start URLs' domains (`--allow-domain` widens it); private
  hosts need `--allow-private-host`; destructive-looking clicks need `--allow-mutation`.
- Defaults: 10 pages, 1000 items, or the limit the prompt states ("up to 10",
  "the first 3 pages"); `--max-pages` and `--max-items` win over both. In list
  mode every start URL's first page is read; `maxPages` bounds the pages after
  them, and on the actor `maxPagesPerStart` caps one listing's pagination and
  `maxConcurrency`/`minConcurrency` set how many replay pages run at once.
- Validate what you extract, not just that it is non-empty: a filled form is not
  always a finished search.

## Secrets

`navvi secrets seal` turns gopass entries, env vars and a secrets file into one
encrypted bundle: set it as `NAVVI_SECRETS` plus `NAVVI_SECRETS_PASSPHRASE` on
Apify or any server and logins replay unattended, no gpg needed. See
[docs/secrets.md](docs/secrets.md).

## More

- [MCP server](#mcp-server) — `navvi mcp`, one `navigate` tool held to the origins you grant.
- [Running on Apify](docs/apify.md) — the actor, residential proxies, pay-per-event.
- [`navvi spec` and `navvi heuristics`](SKILL.md#two-commands-that-read-no-page) — the
  brief as a spec with its open questions, and the rules that decide what a model is asked.
- [Architecture](docs/architecture.md) — every module and import, generated from the
  code and checked in CI.
- [Measurements](docs/measurements.md) · [Recording the demos](docs/recording.md) ·
  [Testing](docs/testing.md).

## Development

```bash
npm ci && npx playwright install chromium
npm run typecheck && npm test && npm run build
```

CI runs the offline suite with Chromium and recorded answers; it needs no key.
Report a failing URL with a redacted summary in
[an issue](https://github.com/fellowship-dev/navvi/issues) — never include browser
profiles, cookies or API keys.

## License

MIT.
