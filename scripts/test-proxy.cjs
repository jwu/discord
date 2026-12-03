// Local test-server helper, not shipped in the image.
// Preload with `node --require ./scripts/test-proxy.cjs` so the Discord Gateway WebSocket uses the HTTP proxy.
// REST and GitHub requests use the proxy through NODE_USE_ENV_PROXY=1 and HTTPS_PROXY.
const { createRequire } = require("node:module");
const { join } = require("node:path");

const root = join(__dirname, "..");
// @discordjs/ws does not export package.json, so resolve its own copy of ws from the package directory.
const fromDiscordWs = createRequire(join(root, "node_modules/@discordjs/ws/package.json"));
const ws = fromDiscordWs("ws");
const { HttpsProxyAgent } = createRequire(join(root, "package.json"))("https-proxy-agent");

const agent = new HttpsProxyAgent(process.env.HTTPS_PROXY || "http://127.0.0.1:7890");
class ProxiedWebSocket extends ws.WebSocket {
  constructor(url, protocols, options = {}) {
    super(url, protocols, { ...options, agent });
  }
}
ws.WebSocket = ProxiedWebSocket;
