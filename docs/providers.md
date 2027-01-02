# Providers

A provider is something that launches a browser and returns a DevTools
endpoint. `navvi mcp` reads pages through the browser of one provider, the one
you name. This page is the contract every provider meets. The same contract in
types is [`src/mcp/provider.ts`](../src/mcp/provider.ts).

There is one built-in provider, `local-process`: a browser the server starts on
this machine and ends itself. Providers for hosted browsers are not written
yet; this contract is what they will be written against.

## Naming a provider

```bash
navvi mcp --provider local-process --allow-origin https://example.com
```

- **One setting, `--provider`.** It is written `name`, or `name:account` for a
  provider whose browsers run on someone's account. No environment variable and
  no configuration file can name a provider for you.
- **No default provider.** Without `--provider` the server does not start.
- **No default account.** A provider that runs on an account is refused without
  one. `local-process` runs on this machine and is refused with one.
- **No fallback.** A provider that is not known, is stopped or cannot be reached
  returns a failure. navvi never tries another provider, another network, a
  browser on this machine or another kind of browser in its place. A server has
  one provider: `--provider` twice is an error.

## The operations

Every provider implements all of these. None is optional except `reconnect`,
and leaving it out is itself an answer.

| Operation | What it means |
|---|---|
| `launch` | Ask for a browser for one session, for the account that was named. The answer is a session with an id. It is not ready yet. |
| `ready` | The browser has answered a command: it has shown the page that only navvi's gateway serves. A machine that exists, a process that runs or a port that is open is not ready. |
| `endpoint` | The browser's DevTools address, which navvi attaches to (below). `local-process` gives none, because it drives its browser itself and nothing else is meant to connect to it. |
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
  `navvi` (the browser failed, or the server stopped) or `provider` (an expiry).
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
  carry a key; messages name an endpoint by scheme, host and port only.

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

A probe that could not look does not answer. When the page it reads the cookie
from does not load, in either session, `probe()` fails and reports nothing: a
failed read is not a `no`.

What the probe reports for the two providers that exist, in CI on Linux and
macOS ([`tests/provider.test.ts`](../tests/provider.test.ts)):

| Provider | Browsers | `reconnect` | `persistence` | Idle expiry | Lease | Close leaves the browser |
|---|---|---|---|---|---|---|
| `local-process` | Camoufox (the default), Chromium | `unsupported` | `no` | Chromium: 5 minutes, set by navvi; the next read then starts a new browser, and no receipt is written (stated, not tested). Camoufox: none | none | `ended` |
| `test-remote` (tests only) | Chromium | `yes` | `no` | none | none | `left running` |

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
