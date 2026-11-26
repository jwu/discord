import { rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { join } from "node:path";

process.umask(0o077);
const directory = process.env.RUNTIME_DIRECTORY;
if (!directory) throw new Error("RUNTIME_DIRECTORY is required");

const publicEndpoints = new Set(["discord.com:443", "api.github.com:443"]);
const discordGateway = /^gateway(?:-[a-z0-9-]+)?\.discord\.gg:443$/;

const connectRelay = createServer((_incoming, response) => {
  response.writeHead(405).end();
});
connectRelay.on("connect", (incoming, downstream, head) => {
  const target = incoming.url?.toLowerCase() ?? "";
  if (!publicEndpoints.has(target) && !discordGateway.test(target)) {
    downstream.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    return;
  }

  const tunnel = request({
    hostname: "127.0.0.1",
    port: 7890,
    method: "CONNECT",
    path: target,
    headers: { host: target },
    agent: false,
  });
  downstream.on("error", () => downstream.destroy());
  downstream.on("close", () => tunnel.destroy());
  tunnel.setTimeout(10_000, () => tunnel.destroy(new Error("Proxy handshake timed out")));
  tunnel.on("error", () => downstream.destroy());
  tunnel.on("connect", (response, upstream, upstreamHead) => {
    if (response.statusCode !== 200) {
      upstream.destroy();
      downstream.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      return;
    }
    upstream.setTimeout(0);
    upstream.on("error", () => downstream.destroy());
    upstream.on("close", () => downstream.destroy());
    downstream.on("close", () => upstream.destroy());
    downstream.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) upstream.write(head);
    if (upstreamHead.length) downstream.write(upstreamHead);
    downstream.pipe(upstream).pipe(downstream);
  });
  tunnel.end();
});

const magpieRelay = createServer((incoming, outgoing) => {
  const route = `${incoming.method} ${incoming.url}`;
  if (route !== "GET /v1/models" && route !== "POST /v1/chat/completions") {
    outgoing.writeHead(403).end();
    return;
  }
  const forwarded = ["accept", "authorization", "content-length", "content-type", "x-session-id", "x-session-affinity"];
  const headers = Object.fromEntries(forwarded.filter((name) => incoming.headers[name] !== undefined)
    .map((name) => [name, incoming.headers[name]]));
  const upstream = request({
    hostname: "127.0.0.1",
    port: 3425,
    method: incoming.method,
    path: incoming.url,
    headers,
    agent: false,
  }, (response) => {
    outgoing.writeHead(response.statusCode ?? 502, {
      "content-type": response.headers["content-type"] ?? "application/octet-stream",
      ...(response.headers["content-encoding"] ? { "content-encoding": response.headers["content-encoding"] } : {}),
    });
    response.on("error", () => outgoing.destroy());
    response.pipe(outgoing);
  });
  upstream.setTimeout(120_000, () => upstream.destroy(new Error("Magpie request timed out")));
  upstream.on("error", () => {
    if (outgoing.headersSent) outgoing.destroy();
    else outgoing.writeHead(502).end();
  });
  outgoing.on("close", () => upstream.destroy());
  incoming.on("error", () => upstream.destroy());
  incoming.pipe(upstream);
});

for (const [server, name] of [[connectRelay, "connect.sock"], [magpieRelay, "magpie.sock"]]) {
  const path = join(directory, name);
  rmSync(path, { force: true });
  server.listen(path);
}
