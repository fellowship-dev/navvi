# Providers

A provider is where the browser runs. `navvi mcp` reads pages through the
browser of one provider, the one you name. This page is the contract every
provider meets. The same contract in types is
[`src/mcp/provider.ts`](../src/mcp/provider.ts).

A provider is one of two kinds, and the session, the expiry and the close
receipt are the same for both:

- **It gives a browser.** The provider launches a browser and returns a
  DevTools endpoint, or drives the browser itself, and the server on this
  machine holds the grant with its own gateway. `local-process` is this kind: a
  browser the server starts on this machine and ends itself.
- **It gives a machine that runs navvi beside the browser.** The grant is held
  there, by the same gateway on that machine's loopback, and the server on this
  machine relays the tool to it. [`pylot`](#the-pylot-provider) is this kind.

Both are built in. A provider for a hosted browser that navvi attaches to over
the network is not written.

## Naming a provider

```bash
navvi mcp --provider local-process --allow-origin https://example.com
navvi mcp --provider pylot:cloudflare/<recipe> --allow-origin https://example.com
```

- **One setting, `--provider`.** It is written `name`, or `name:account` for a
  provider whose browsers run on someone's account. No environment variable and
  no configuration file can name a provider for you.
- **No default provider.** Without `--provider` the server does not start.
- **No default account.** A provider that runs on an account is refused without
  one. `local-process` runs on this machine and is refused with one. `pylot`
  is refused without its route and its recipe, and neither has a default.
- **No fallback.** A provider that is not known, is stopped or cannot be reached
  returns a failure. navvi never tries another provider, another network, a
  browser on this machine or another kind of browser in its place. A server has
  one provider: `--provider` twice is an error.

## The operations

Every provider implements all of these. None is optional except `reconnect`,
and leaving it out is itself an answer.

| Operation | What it means |
|---|---|
| `launch` | Ask for a browser for one session, for the account that was named. The answer is a session with an id. It is not ready yet. A provider that gives a machine that runs navvi is asked for the machine, under the same name. |
| `ready` | The browser has answered a command: it has shown the page that only navvi's gateway serves. A machine that exists, a process that runs or a port that is open is not ready. For a provider that gives a machine, ready is the navvi on that machine answering a tool listing; its browser is started by that navvi on the first read, under this same rule. |
| `endpoint` | The browser's DevTools address, which navvi attaches to (below). `local-process` gives none, because it drives its browser itself and nothing else is meant to connect to it. `pylot` gives none: nothing on this machine talks to that browser. |
| `reconnect` | Connect again, by session id, to a session that is still alive. A provider that cannot leaves the operation out. |
| `expiry` | What ends a session without anyone asking: an idle time (no command for that long), a lease (that long after launch, whatever the browser is doing), both or neither. The provider states which apply and how long they are. |
| `close` | End the session. A session is ended once, and a close always answers with a receipt. |

## The close receipt

```json
{
  "provider": "local-process",
  "account": null,
  "session": "local-5f0c…",
  "endedBy": "caller",
  "reason": "the caller asked to close",
  "closedAt": "2027-01-02T01:14:07.512Z",
  "browser": "ended"
}
```

- `endedBy` says who ended it: `caller` (the `close` operation of the tool),
  `navvi` (the browser failed, or the server stopped) or `provider` (an expiry,
  or an end the provider recorded that is not known to be navvi's own).
- `browser` says what became of the browser, and only what was confirmed:
  `ended` (it was the provider's to end, and the end was confirmed),
  `left running` (it was not navvi's: navvi ended its own context and
  connection without an error, and the same browser answered afterwards:
  navvi asks the endpoint's host and port which browser is there, and where
  that gives no answer the receipt says `unknown`),
  `never started` (navvi asked for a browser and none started), or `unknown`
  (none of these could be confirmed, which includes an endpoint nothing
  answered at).
- A provider ends a browser only when it owns it. A browser navvi attached to
  is never ended by navvi.
- `session` is an id the provider makes up. It is never the endpoint, which can
  carry a key; messages name an endpoint by scheme, host and port only. For
  `pylot` it is the id of the box, so the receipt can be held against
  `pylot devbox status <id>`.
- A provider that keeps its own record of how a session ended writes the
  receipt from that record. `pylot` does: when Pylot recorded the stop,
  `closedAt` is the time it recorded (the time navvi looked, when it recorded
  none or did not confirm the stop), `reason` repeats the reason it recorded,
  and `endedBy` is `provider` when the box was not stopped by navvi's own stop.

The `navigate` tool returns the receipt as `receipt` in the result of `close`,
and in a read that is `blocked` because the browser failed or was no longer
there, since navvi then ends the session itself and the next read asks the
provider for a new one. A `close` with no session open has nothing to end and
returns none.

## Capabilities

A provider does not write down what it can do. `probe()` in
[`src/mcp/probe.ts`](../src/mcp/probe.ts) launches sessions with it and
reports what happened, so the answer describes the provider as it is today.

| Capability | How the probe reads it | Answers |
|---|---|---|
| `reconnect` | It opens an empty tab with a made-up name over one DevTools connection, drops the connection, reconnects by session id, waits for that session to be ready and looks for the tab. | `yes`, `no` (the reconnect failed, the session did not become ready, or the tab was gone), `unsupported` (no `reconnect` operation, or no endpoint) |
| `persistence` | It stores a cookie in one session, closes the session, and asks a second session for the cookie. | `yes`, `no` |

For a provider that gives a machine, `probeHosted()` asks the same two
questions. Such a provider has no `reconnect` operation and no endpoint, which
is `unsupported`. Persistence is read through the tool: the navvi on each
machine is started with the probe page's origin as its whole grant.

A probe that could not look does not answer. When the page it reads the cookie
from does not load, in either session, `probe()` fails and reports nothing: a
failed read is not a `no`.

What the probe reports, in CI on Linux and macOS
([`tests/provider.test.ts`](../tests/provider.test.ts)) for the first two
rows. The `pylot` row is from boxes: CI has no Pylot account, and runs the
probe against a stand-in for the `pylot` command
([`tests/pylot.test.ts`](../tests/pylot.test.ts)).

| Provider | Browsers | `reconnect` | `persistence` | Idle expiry | Lease | Close leaves the browser |
|---|---|---|---|---|---|---|
| `local-process` | Camoufox (the default), Chromium | `unsupported` | `no` | Chromium: 5 minutes, set by navvi; the next read then starts a new browser, and no receipt is written (stated, not tested). Camoufox: none | none | `ended` |
| `test-remote` (tests only) | Chromium | `yes` | `no` | none | none | `left running` |
| `pylot` | Camoufox (the default), Chromium | `unsupported` | `no` (one pair of boxes, Camoufox, January 2, 2027) | none for the box; the Chromium inside it as `local-process` | the recipe's, fixed when the box starts and read from Pylot (40 minutes on the recipe that was tried) | `ended`, when Pylot's record says `terminated` |

`reconnect: yes` says this much: the browser kept a tab when one DevTools
connection to it was dropped and another was made by session id. It does not
say that a session comes back after every connection to it was lost.
`navvi mcp` does not resume a tab yet: every attach reads in a new browser
context of its own.

**Persistence is a capability a provider may lack.** Nothing in navvi asks for
it today. The rule for what will: a job that needs persistence and is given a
provider without it is refused. It is not moved to a provider that has it.

## Attaching to a browser navvi did not launch

Given a DevTools endpoint, navvi reads through a browser it did not start,
under the same [origin grant and the same four outcomes](../README.md#mcp-server)
as a browser it starts. What that rests on is said below, with what was
observed and what is taken on trust. navvi could not choose how that browser
was started, so it attaches only when all of this is true, and otherwise reads
nothing and says which part failed:

1. **A browser answers at the endpoint.** If none does, the read is `blocked`.
2. **The browser's requests reach navvi's gateway, loopback included.** navvi
   makes a browser context of its own with the gateway as its proxy and reads
   only there, never in a tab that was already open. Before any page, that
   context must show two pages only the gateway serves: one by name, and one at
   the gateway's own loopback address, which a browser that sends loopback
   requests direct cannot show. A browser on another machine cannot reach a
   gateway on this one, and fails here.
3. **The browser reports the switches that hold WebRTC to the proxy.** WebRTC
   does not use an HTTP proxy, and the switches that hold it
   (`--webrtc-ip-handling-policy=disable_non_proxied_udp` and
   `--force-webrtc-ip-handling-policy`) can only be given when a browser
   starts. navvi reads the command line the browser reports and attaches only
   when both are in force. A provider has to start its browser with them. This
   is read, not tried: navvi trusts what the browser reports about itself.

**What was observed.** On made-up pages served over plain HTTP from loopback,
with a Chromium started outside navvi, every client test of the launched
browsers passes on the attached one
([`tests/mcp.test.ts`](../tests/mcp.test.ts), on Linux and macOS), with the
outcomes the Playwright driver gives, and no request reaches an origin that was not granted, by address,
link, redirect, picture, frame, `fetch`, WebSocket or service worker.

**What was not.** No test page uses HTTPS and none sends WebRTC traffic, on an
attached browser or a launched one. An attached Chromium is driven by
Playwright, and a Chromium navvi starts by agent-browser, so for a page that
sends the tab to another page the attached browser gives that page's status
where the launched one cannot (the README says which driver does what).

**Which browsers can be attached.** Chromium, and browsers that speak the
DevTools protocol. Camoufox cannot: it is Firefox, which has no DevTools
endpoint, so Camoufox runs only under `local-process`. Camoufox stays the
default browser; a provider that attaches needs `--browser chromium`, and navvi
does not change the browser for you.

What attaching does not cover, beyond the limits the README lists for every
browser: tabs and contexts that are not navvi's, the browser's own background
requests outside navvi's context, and whatever the browser's starter can see.
A remote browser sees every page it reads.

## The `pylot` provider

A box of [Pylot](https://github.com/fellowship-dev/pylot-devboxes), our devbox
tool, that runs the whole of `navvi mcp` beside its browser. The gateway, the
browser and the grant are on the box's loopback, the arrangement
`local-process` has on one machine, so nothing new has to hold the grant. The
server on this machine keeps the session and relays the tool.

```bash
navvi mcp --provider pylot:cloudflare/<recipe> --allow-origin https://example.com
```

**What you name.** The route and the recipe, as `pylot:<route>/<recipe>`.

- The route is what `pylot devbox --provider` takes. navvi drives the
  `cloudflare` route and refuses any other; Pylot's other route has another
  command set.
- The recipe is a browser recipe of your Pylot Worker that declares a preview
  port (`pylot devbox --provider cloudflare recipes` lists both) and holds no
  credentials. navvi asks Pylot for its recipes first and starts no box for a
  recipe that is missing, has no browser or has no preview port. It starts
  none for a recipe whose credential profile is not `fixture` or `none`, or
  that Pylot gives declared credentials (`recipes --secrets <recipe>`, which
  reports names only), or when Pylot does not answer that question: a browser
  reads pages nobody here wrote, and goes only in a box that holds nothing.
- Neither has a default, and there is no flag or environment variable beside
  `--provider`. Which Worker and which operator that is belongs to the `pylot`
  command installed on this machine; navvi runs that command and never reads
  its configuration. `--headed` is refused: the browser is on another machine.

**What it needs.** The `pylot` command on `PATH`, set up for the Cloudflare
route. A built navvi: the provider copies its own package files, the ones
`npm pack` carries, into the box. In a directory the package lists, only
what the build makes is copied: a compiled file beside the source map that
names it, and the one file the build copies as it is. Any other file there
stops the launch before Pylot is asked for anything, so a file somebody left
in the build directory, a script included, does not travel. A compiled file
and its map left over from an earlier build are the build's, and do. In the box: Node 22 or newer,
the npm registry and the browser's download. The provider is not in a published
release yet, so it is run from a checkout:

```bash
npm ci && npm run build
node dist/bin/cli.js mcp --provider pylot:cloudflare/<recipe> --allow-origin https://example.com
```

**The client's time limit.** The first `read` of a session waits for the box:
about four minutes in the runs below. An MCP client gives a tool call a time
limit, and the MCP TypeScript SDK's default is 60 seconds. Give the call ten
minutes (`timeout` in the request options of `callTool`, or your client's
setting for tool calls). A client that gives up earlier gets its own timeout
error; the server goes on starting the same box, starts no second one, and
answers a later read from it. Reads after the first take about a second.

**What it does.**

| Step | What happens |
|---|---|
| `launch` | On the first `read` that is not refused: `recipes`, `recipes --secrets <recipe>`, then `up <recipe>` with a label. The box's id is the session's id, and its lease is read from `status`. An `up` that fails, or does not answer in five minutes, returns a failure with the error Pylot gave. Pylot names the id it chose before it asks for the box, so navvi looks that id up: when Pylot has no such box, none was started; a box that was started is stopped and the stop is read back from its record; when neither can be confirmed, the failure names the box and the command that stops it. No other route, recipe or provider is tried, and no browser is started on this machine. |
| `ready` | The package is copied in with `push` and installed with `npm install --omit=dev`, the browser is downloaded with the command this release pins, and `navvi mcp --provider local-process` is started in the box with the same `--browser`, `--allow-origin` and `--allow-private-host`. The session is ready when that navvi has answered a tool listing with `navigate` and nothing else. Pylot calling the box ready is not that. The wait for it ends with the lease: a box whose lease is over is not called ready. |
| `read`, `follow` | What `local-process` refuses before it asks its browser is refused here, in the same words, before a box is asked: a `read` with no address, an address that is not http or https, an http or https address with a user name or a password (which is not repeated or sent), an origin outside the grant, and a `follow` whose ref is not a link of the page last read. These start no box. Everything else is passed to the navvi in the box, which holds the grant for all the browser does and decides the outcome. Its answer is returned as it is but for the links' refs: each box counts its pages from one, so this server names the links with its own count, and a ref from a box that is gone is never a link of the next one. |
| `expiry` | A lease and no idle end. The lease is fixed when the box starts; it is checked before every call, a call is never sent to a box whose lease is over, and a call that is on its way is given up when the lease ends. The steps of a start that come after the lease has been read are held to it as well: none of them waits past the end of the lease. The lease is read with `status` right after `up`, and that one look has its own limit of a minute. |
| `close` | `status`, `down`, `status`. The receipt is written from Pylot's record: `browser` is `ended` only when the record says `terminated`, `closedAt` is its `stoppedAt`, and `reason` repeats its `endReason`. What the record leaves out the receipt does not supply: a missing reason or time is named as missing, and when the time is missing `closedAt` is the time navvi read the record, which `reason` says. For a box Pylot records as terminated, `endedBy` is the caller or navvi only when Pylot confirmed this close's own stop: the record does not say which operator stopped a box, so a box it says an operator stopped, when this stop was not confirmed, is reported as ended by the provider, and `reason` says that the recorded stop is not known to be this one. When the box's fate is `unknown`, `endedBy` says who ended the navvi session, not who stopped the box. When Pylot does not confirm the stop, or is still stopping the box, `browser` is `unknown` and the reason gives the time the lease ends and the command that stops the box. A close always answers with a receipt, also when the `pylot` command can no longer be run. |
| the server stopping | When the client closes the stream or the process is told to stop, the session is closed as above. A box that is still starting is waited for and asked to stop, with the same receipt, and no step of its start runs after that. A close that is already under way is waited for. Nobody reads a tool result by then, so stderr says what a caller would have been told: a session that was not confirmed ended, and a start that failed, with what became of its box. A stop that Pylot did not confirm is also said on stderr when it happens, whether or not a caller is waiting for the receipt: the box, why the stop is not confirmed, when its lease ends and the command that stops it. |

**A box that ends by itself.** When the lease runs out, the container exits or
the way into the box is lost, the read is `blocked` and carries the receipt,
and the next read starts a new box. The receipt says `endedBy: provider` with
Pylot's reason (`lease_expired`, `container_exited`) when Pylot's record shows
the box had ended already. When the box was still running and only could not
be reached, navvi asks Pylot to stop it. The receipt says `endedBy: navvi` when Pylot
confirmed that stop or the box's fate is unknown, and `endedBy: provider`
when Pylot recorded a stop that is not known to be navvi's own.

A read that is `blocked` because the browser in the box failed carries the
receipt of that browser's session, with `provider: local-process`: the navvi
in the box ended its browser and starts another on the next read. The box is
still running. A receipt with `provider: pylot` ends the navvi session on
the box; only `browser: ended` in it confirms that the box stopped.

**The way in.** Pylot carries no stdin into a box, and `exec` ends after 60
seconds. It does carry HTTP, with `pylot devbox forward`, to the one port a
recipe declares, and refuses a request without the operator's token.
`src/mcp/pylot-guest.ts` runs in the box and puts the stdio of `navvi mcp`
behind that port: one JSON-RPC message in a `POST`, its answer in the
response. Every message has to be proved to come from the provider; without
a proof the answer is 404. The proof rests on a secret that is never sent.
Pylot copies a file into a box through command lines there, so a secret in a
file would be as visible as one in an argument, and Pylot's Worker passes an
`authorization` header on to the box, so a secret in a request would travel
too. Instead the provider and the program in the box each make a key pair
(X25519), exchange the public halves, the provider's in the settings file and
the box's at `GET /key`, and derive the same secret from them. Each message
then carries a count and a keyed digest (HMAC-SHA256) of the count and the
body; the box accepts a count once, and only when it is higher than the last,
so a message that was seen on its way cannot be sent again. The secret is in
no file, no command line, no request and no record of Pylot's. This keeps
another program in the box from using the browser through the port. It is no
defence against Pylot itself, which carries the key exchange and could stand
in the middle of it. The `forward` command listens on this machine's loopback
for as long as the session lasts.

**What reaches the box.** navvi's package, the grant, the browser's name and
a public key. No credential of this machine: the operator's token stays with
the `pylot` command, which does not pass it on to the box. What Pylot says
when a command fails is repeated in messages and receipts as one short line.
As a precaution, four things are taken out of it first: a value after
`bearer` or `basic`; the user name and password of an address; everything after a field named like a credential
(token, secret, password, key, authorization, credential, cookie, session)
that is followed by `=` or `:`, quoted or not; and any unbroken run of 32 or
more key-like characters that is not a box's id. That is a filter on shapes,
not a promise that no credential can pass.

**What was observed**, on January 2, 2027, from one machine with the `pylot`
command and the packed package of commit `b8548a6`, on made-up pages served
inside the box by two servers, one granted and one not. Camoufox, on a recipe
with a 40-minute lease:

- The box's navvi answered a tool listing, with `navigate` alone, 255 seconds
  after the box was asked for. Pylot called the box ready after 91 seconds;
  the copy of the package, its install, the browser's download and the start
  of navvi in the box took the rest.
- A granted page was read (`complete`) and its link followed (`complete`).
  The address of the server that was not granted was `denied` by the navvi in
  the box, and a page that asks that server for a picture was `partial` and
  named it. That server logged no request. A ref of an earlier page was
  `denied`.
- The first read took 6.1 seconds, the others 0.8 to 1.4, a refusal 0.2, and
  `close` 6.1.
- `close` returned a receipt with `endedBy: caller`, `browser: ended` and a
  `closedAt` equal to the `stoppedAt` of Pylot's record, which said
  `terminated`, `operator_stop`.

An earlier pair of boxes, with the package of commit `90a6773`, gave the
capability row: a cookie stored in the first box was kept inside that session
and was not there in the second, `persistence: no`. Those two boxes were
ready after 252 and 253 seconds.

These runs drove the provider's session directly: launch, ready, the tool of
the navvi in the box, close. The relay in front of it and the `navvi mcp`
command ran in the tests only, because the machine the runs were made from
has none of navvi's dependencies installed.

**What it does not hold.** Everything in the box that is not a request of
navvi's browser. The box has open outbound access and the browser runs there
without its own sandbox, so a page that escaped the browser, or any other
program in the box, is not held to the grant. Also:

- Every page in these runs was plain HTTP, as in the other tests.
- A server that is killed cannot stop its box. The box runs until its lease
  ends, which is at most the recipe's lease. A server that is told to stop
  first waits for Pylot to answer a start that is under way, so that it can
  stop the box: up to the five minutes `up` may wait for a free slot.
- Each read goes through Pylot's Worker and takes a few tenths of a second
  longer than in the box. A read may take up to three minutes before the
  session is given up.
- One session is one box.
- The recipe check is Pylot's word: the credential profile in its list and
  the names `recipes --secrets` reports. navvi does not look inside the box.
- Not tried: a lease that runs out during a live read (the tests end it on a
  stand-in), the Chromium of a live box through this provider, a Worker whose
  boxes are all in use, and Windows.

## Where each rule comes from

The Pylot contract and its persistence rule are public:
[provider contract](https://github.com/fellowship-dev/pylot-devboxes/blob/main/openwiki/decisions/0001-provider-contract.md),
[persistence and resume](https://github.com/fellowship-dev/pylot-devboxes/blob/main/openwiki/decisions/0004-persistence.md),
[comparison of its backends](https://github.com/fellowship-dev/pylot-devboxes/blob/main/openwiki/handbook/comparison.md).
The counts below, and the two trials of January 1, 2027, are from the
maintainers' operating records, which are not public; they are given as what
led to each rule, and cannot be checked from this repository.

| Rule | What happened |
|---|---|
| One contract that every provider passes | Pylot, our devbox tool, added a second backend that never joined its contract and became a second client with its own commands (record to December 2026). |
| Name the provider and the account every time; no default, no fallback | Pylot's default route went dead and blocked work 13 times. |
| Read capabilities from a live probe | Pylot's hand-written capability table drifted from what its backends did. |
| Ready means the browser answered | Pylot reported a box ready before its browser answered 10 times. |
| Every close returns who ended it, when and why | About fifteen Pylot boxes vanished before its stop record existed, with nothing to say what ended them. |
| Persistence is a capability; a job that needs it is refused, not moved | Pylot's backends differ in what survives a stop: one restores files, one wakes a saved process, one keeps nothing. The same job does not mean the same thing on each. |
| Expiry is idle, lease or both, stated per provider | Measured on January 1, 2027: a hosted browser session ended by itself 62 seconds after its last command, with the reason recorded; a devbox has no idle end, only a fixed lease. |
| Reconnect is by session id and is probed with a tab | Same trial: a tab and its title survived a dropped connection and a reconnect by session id. The probe repeats that test with a tab it finds by its address. |
| A closed session refuses, and the receipt is the proof | Same trial: a close answered in 0.2 seconds, the history recorded the reason, and a closed session refused a new connection with HTTP 410. |
| One launch path, and a missing piece stops with one line | Flowchad, our flow walker, has had one start function since December 20, 2026, for a local browser or a remote endpoint. A missing piece stops with a one-line fix and nothing is downloaded silently. |
| Attach proves the route on the live browser, before any page | Local isolation trial, January 1, 2027: Chromium asked for hosts of its own at start, and only the allowlist refused them. Pylot: a sandboxed shell reached a host that was not listed until strict allowlisting was set, so containment is tested on the thing that runs, not assumed from how it was set up. |
