/**
 * Run by `standStill` in mcp.test.ts while the test's own process waits for it. Connects to a port on loopback once for
 * each URL and sends a request for it, or only connects for an empty one, and ends when the system shows all of it
 * waiting on the port's side. With the client port of a connection the test opened itself, which is descriptor 3 here, the
 * first request is sent on that one. It ends `longer` ms after all is waiting.
 *
 *   node stand-still.mjs <port> <client port or -> <longer> [url ...]
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeSync } from "node:fs";
import { connect } from "node:net";

const [port, open, longer, ...urls] = process.argv.slice(2);
/** For each client port, how many bytes must be waiting. */
const expected = new Map();
const requestFor = (url) => (url === "" ? "" : `GET ${url} HTTP/1.1\r\nHost: ${new URL(url).host}\r\n\r\n`);

if (open !== "-") {
  const request = Buffer.from(requestFor(urls.shift()));
  for (let sent = 0; sent < request.length; ) {
    try {
      sent += writeSync(3, request, sent);
    } catch (error) {
      if (error.code !== "EAGAIN") throw error;
    }
  }
  expected.set(Number(open), request.length);
}

await Promise.all(
  urls.map(async (url) => {
    const socket = connect(Number(port), "127.0.0.1");
    await new Promise((done, failed) => socket.once("connect", done).once("error", failed));
    const request = requestFor(url);
    if (request !== "") await new Promise((done) => socket.write(request, done));
    expected.set(socket.localPort, Buffer.byteLength(request));
  }),
);

/** What waits unread on the port's side of each open connection, by client port, as the system reports it. */
function waiting() {
  const unread = new Map();
  if (process.platform === "linux") {
    const end = (number) => `0100007F:${Number(number).toString(16).toUpperCase().padStart(4, "0")}`;
    for (const line of readFileSync("/proc/net/tcp", "utf8").split("\n").slice(1)) {
      const [, local, remote, state, queues] = line.trim().split(/\s+/);
      if (local === end(port) && state === "01") unread.set(parseInt(remote.split(":")[1], 16), parseInt(queues.split(":")[1], 16));
    }
  } else {
    for (const line of execFileSync("netstat", ["-an", "-p", "tcp"], { encoding: "utf8", maxBuffer: 1 << 26 }).split("\n")) {
      const [, received, , local, remote, state] = line.trim().split(/\s+/);
      if (local === `127.0.0.1.${port}` && state === "ESTABLISHED") unread.set(Number(remote.split(".").at(-1)), Number(received));
    }
  }
  return unread;
}

// Until it is there, however long that takes; the test gives up on this process if it never is.
for (let unread = waiting(); [...expected].some(([client, bytes]) => unread.get(client) !== bytes); ) unread = waiting();
setTimeout(() => process.exit(0), Number(longer));
