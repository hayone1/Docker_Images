// MCP for the craft apps open in browser tabs. Each MCP session runs the app's CLI in bridge mode
// and relays its control-protocol requests to the tab opened with the same session key.
//
//   wss://<host>/<key>/tab/<app>       the tab (craft-remote.js)
//   https://<host>/<key>/<app>/mcp     the MCP client
//   POST https://<host>/<key>/<app>/files  {op, ...}: file transfers with the tab (craft-files.js)
//   node relay.mjs mint [hours]        prints a new key, valid for [hours] (default 24)
//   POST /mint?app=<app>&hours=<n>     the same as JSON          } for the proxy in front of the apps,
//   /storage/<app>/<action>            cloud storage (storage.mjs) } which sends X-Gateway-Secret: MCP_KEY
//   POST /mint with Authorization: Bearer <a MINT_TOKENS token>: a key for an editor that frames the
//       apps itself (craft-vscode's craft.relayUrl). Such a token can mint keys and nothing else.
//   PORT                               the port to listen on (default 8080)
//
// A key is <expiry>.<nonce>.<signature> signed with MCP_KEY, so keys need no storage and expire.
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import net from "node:net";
import { createInterface } from "node:readline";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { WebSocketServer } from "ws";
import { checkSession, handleStorage, loginPage } from "./storage.mjs";

const MASTER = process.env.MCP_KEY ?? "";
if (MASTER.length < 16) throw new Error("MCP_KEY must be at least 16 characters");
const TIMEOUT_MS = 120_000;
const IDLE_MS = 60 * 60_000;

const BRIDGE = {
  photocraft: (p) => ["--bridge", `127.0.0.1:${p}`, "--control-token-file", "/tmp/control.token"],
  vectorcraft: (p) => ["--connect", `127.0.0.1:${p}`],
  lightcraft: (p) => ["--connect", `127.0.0.1:${p}`],
  filmcraft: (p) => ["--bridge", `127.0.0.1:${p}`],
  effectcraft: (p) => ["--bridge", `127.0.0.1:${p}`],
  wordcraft: (p) => ["--connect", `127.0.0.1:${p}`],
  gridcraft: (p) => ["--connect", String(p)],
  deckcraft: (p) => ["--connect", `127.0.0.1:${p}`],
  blender: (p) => ["--connect", `127.0.0.1:${p}`], // blender-cli.mjs
};
// The CLIs that read the control token from the environment rather than from a flag.
const BRIDGE_ENV = {
  vectorcraft: () => ({ VECTORCRAFT_CONTROL_TOKEN: token }),
  effectcraft: () => ({ EFFECTCRAFT_CONTROL_TOKEN: token }),
  wordcraft: () => ({ WORDCRAFT_CONTROL_KEY: token }),
  gridcraft: () => ({ GRIDCRAFT_CONTROL_TOKEN: token }),
  blender: () => ({ BLENDER_CONTROL_TOKEN: token }),
};

const PUBLIC_HOST = process.env.PUBLIC_HOST;
// Tokens that may only mint keys, comma separated: one per editor or team, so one can be revoked.
const MINT_TOKENS = (process.env.MINT_TOKENS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
for (const t of MINT_TOKENS) if (t.length < 16) throw new Error("MINT_TOKENS: each token needs at least 16 characters");
const MAX_HOURS = 30 * 24;

const sign = (payload) => createHmac("sha256", MASTER).update(payload).digest("base64url").slice(0, 32);
const same = (a, b) => Buffer.from(a).length === Buffer.from(b).length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

const mint = (hours) => {
  const expiry = Math.floor(Date.now() / 1000) + Math.round(Math.min(Math.max(hours, 1), MAX_HOURS) * 3600);
  const payload = `${expiry}.${randomBytes(9).toString("base64url")}`;
  return { key: `${payload}.${sign(payload)}`, expires: expiry * 1000 };
};

if (process.argv[2] === "mint") {
  console.log(mint(Number(process.argv[3] ?? 24)).key);
  process.exit(0);
}

const valid = (key) => {
  const [expiry, nonce, signature] = key?.split(".") ?? [];
  return Boolean(signature) && Number(expiry) * 1000 >= Date.now() && same(signature, sign(`${expiry}.${nonce}`));
};

const token = randomBytes(32).toString("hex");
writeFileSync("/tmp/control.token", token, { mode: 0o600 });

const tabs = new Map();
const waiting = new Map();
const sessions = new Map();
let nextId = 1;

// A request for the tab of `slot`: its reply goes to `deliver`, or a timeout after TIMEOUT_MS.
const toTab = (slot, method, params, deliver) => {
  const tab = tabs.get(slot);
  if (!tab) return deliver({ ok: false, error: "no tab is connected for this key; open the app with its relay link" });
  const relayId = nextId++;
  const entry = { slot, relayId, deliver };
  entry.timer = setTimeout(() => answer(entry, { ok: false, error: "timeout" }), TIMEOUT_MS);
  waiting.set(relayId, entry);
  tab.send(JSON.stringify({ id: relayId, method, params }));
};

const answer = (entry, reply) => {
  clearTimeout(entry.timer);
  waiting.delete(entry.relayId);
  entry.deliver(reply);
};

// The bridge server one CLI connects to, relaying to the tab of `slot` (<key>/<app>).
// The CLI authenticates with the token in one `auth {token}` frame, or (photocraft 0.23+) with a
// challenge: `auth.challenge {clientNonce}` is answered with {serverNonce, serverProof}, then
// `auth {proof}`. A proof is HMAC-SHA256 keyed by the token over "photocraft-control-v1 <role>\n<client
// nonce>\n<server nonce>", in hex. The label is the same for every app (craft-libs' automation crate).
const proof = (role, clientNonce, serverNonce) =>
  createHmac("sha256", token).update(`photocraft-control-v1 ${role}\n${clientNonce}\n${serverNonce}`).digest("hex");
const HEX256 = /^[0-9a-f]{64}$/;

const controlServer = (slot) => net.createServer((socket) => {
  const reply = (msg) => socket.write(`${JSON.stringify(msg)}\n`);
  let challenge = null; // [client nonce, server nonce] until the `auth` that answers it
  createInterface({ input: socket }).on("line", (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return reply({ id: null, ok: false, error: "bad JSON" }); }
    const id = msg.id ?? null;
    const refused = { id, ok: false, error: "authentication required" };
    if (msg.method === "auth.challenge") {
      const clientNonce = String(msg.params?.clientNonce ?? "").toLowerCase();
      if (!HEX256.test(clientNonce)) return reply(refused);
      const serverNonce = randomBytes(32).toString("hex");
      challenge = [clientNonce, serverNonce];
      return reply({ id, ok: true, result: { serverNonce, serverProof: proof("server", clientNonce, serverNonce) } });
    }
    if (msg.method === "auth") {
      const answered = challenge;
      challenge = null;
      const ok = answered
        ? same(String(msg.params?.proof ?? "").toLowerCase(), proof("client", ...answered))
        // wordcraft sends {method: "auth", key} with the key beside the method.
        : [msg.params?.token, msg.params?.key, msg.key].includes(token);
      return reply(ok ? { id, ok, result: { authenticated: true } } : refused);
    }
    // craft.files belongs to the files endpoint below, not to the app's CLI.
    if (msg.method === "craft.files") return reply({ id, ok: false, error: "unknown method" });
    toTab(slot, msg.method, msg.params ?? {}, (r) => { if (!socket.destroyed) reply({ ...r, id }); });
  });
  socket.on("error", () => {});
});

async function openSession(key, app) {
  const control = controlServer(`${key}/${app}`);
  await new Promise((resolve) => control.listen(0, "127.0.0.1", resolve));
  const cli = new StdioClientTransport({ command: `${app}-cli`, args: ["mcp", ...BRIDGE[app](control.address().port)],
    env: BRIDGE_ENV[app]?.(), stderr: "inherit" });
  const session = { key, app, seen: Date.now() };
  const http = new StreamableHTTPServerTransport({
    sessionIdGenerator: randomUUID,
    onsessioninitialized: (id) => sessions.set(id, session),
  });
  session.http = http;
  session.close = () => {
    sessions.delete(http.sessionId);
    control.close();
    cli.close().catch(() => {});
    http.close().catch(() => {});
  };
  http.onmessage = (msg) => cli.send(msg).catch(() => session.close());
  cli.onmessage = (msg) => http.send(msg).catch(() => {});
  http.onclose = cli.onclose = session.close;
  await cli.start();
  await http.start();
  return session;
}

const readBody = async (req, limit = Infinity) => {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > limit) throw Object.assign(new Error("request too large"), { status: 413 });
  }
  return body ? JSON.parse(body) : undefined;
};

// File transfers between an editor (craft-vscode) and the tab: one {op, ...} request per call,
// a file in parts of a few MB. craft-files.js in the app images answers.
const FILES_BODY_MAX = 24 << 20;
async function filesRequest(req, res, key, app) {
  if (req.method !== "POST") return res.writeHead(405, { allow: "POST" }).end();
  let params;
  try {
    params = await readBody(req, FILES_BODY_MAX);
  } catch (e) {
    return res.writeHead(e.status ?? 400).end();
  }
  if (!params || typeof params !== "object" || Array.isArray(params) || typeof params.op !== "string") return res.writeHead(400).end();
  toTab(`${key}/${app}`, "craft.files", params, (reply) => {
    if (!res.writableEnded) res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(reply));
  });
}

const fromProxy = (req) => same(req.headers["x-gateway-secret"] ?? "", MASTER);
const mayMint = (req) => {
  if (fromProxy(req)) return true;
  const [scheme, given = ""] = String(req.headers.authorization ?? "").split(" ");
  return scheme === "Bearer" && given !== "" && MINT_TOKENS.some((t) => same(given, t));
};

const mintRequest = (req, res, url) => {
  const app = url.searchParams.get("app");
  if (req.method !== "POST" || !mayMint(req) || !(app in BRIDGE) || !PUBLIC_HOST) {
    return res.writeHead(404).end();
  }
  const { key, expires } = mint(Number(url.searchParams.get("hours")) || 24);
  // PUBLIC_HOST is a host and optional path (craft-hub: <host>/_relay), https unless it names http://.
  const base = PUBLIC_HOST.includes("://") ? PUBLIC_HOST.replace(/\/$/, "") : `https://${PUBLIC_HOST}`;
  res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify({
    expires,
    tab: `${base.replace(/^http/, "ws")}/${key}/tab/${app}`,
    mcp: `${base}/${key}/${app}/mcp`,
  }));
};

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://relay");
  if (url.pathname === "/healthz") return res.end("ok");
  if (url.pathname === "/mint") return mintRequest(req, res, url);
  if (url.pathname === "/session/check") return fromProxy(req) ? checkSession(req, res) : res.writeHead(404).end();
  if (url.pathname === "/session/login-page") return fromProxy(req) ? loginPage(res) : res.writeHead(404).end();
  if (url.pathname.startsWith("/storage/")) {
    const [, , app, action] = url.pathname.split("/");
    if (!fromProxy(req) || !(app in BRIDGE)) return res.writeHead(404).end();
    return handleStorage(req, res, app, action, url);
  }
  const [key, app, leaf, ...more] = url.pathname.split("/").filter(Boolean);
  if (!valid(key) || !(app in BRIDGE) || more.length) return res.writeHead(404).end();
  if (leaf === "files") return filesRequest(req, res, key, app);
  if (leaf !== "mcp") return res.writeHead(404).end();
  try {
    const body = req.method === "POST" ? await readBody(req) : undefined;
    const id = req.headers["mcp-session-id"];
    let session = id && sessions.get(id);
    if (id && (!session || session.key !== key || session.app !== app)) return res.writeHead(404).end();
    if (!session) {
      if (body?.method !== "initialize") return res.writeHead(400).end();
      session = await openSession(key, app);
    }
    session.seen = Date.now();
    await session.http.handleRequest(req, res, body);
  } catch (e) {
    console.error(`${app}: ${e}`);
    if (!res.headersSent) res.writeHead(500).end();
  }
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 64 << 20 });
server.on("upgrade", (req, socket, head) => {
  const [key, tab, app] = new URL(req.url, "http://relay").pathname.split("/").filter(Boolean);
  if (!valid(key) || tab !== "tab" || !(app in BRIDGE)) return socket.destroy();
  const slot = `${key}/${app}`;
  wss.handleUpgrade(req, socket, head, (ws) => {
    tabs.get(slot)?.close(4000, "replaced by a newer tab");
    tabs.set(slot, ws);
    ws.isAlive = true;
    ws.on("pong", () => (ws.isAlive = true));
    ws.on("message", (data) => {
      let reply;
      try { reply = JSON.parse(data); } catch { return; }
      const entry = waiting.get(reply.id);
      if (entry?.slot === slot) answer(entry, reply);
    });
    ws.on("close", () => {
      if (tabs.get(slot) !== ws) return;
      tabs.delete(slot);
      for (const entry of waiting.values()) if (entry.slot === slot) answer(entry, { ok: false, error: "the tab disconnected" });
    });
  });
});

setInterval(() => {
  for (const ws of tabs.values()) {
    if (!ws.isAlive) ws.terminate();
    ws.isAlive = false;
    ws.ping();
  }
  for (const session of sessions.values()) if (Date.now() - session.seen > IDLE_MS) session.close();
}, 30_000);
server.listen(Number(process.env.PORT) || 8080);
