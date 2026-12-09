import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  AGENT_NAME_RE,
  DEFAULT_AGENTS,
  DEVICE_NAME_RE,
  loadConfig,
  parseMcpServers,
  type FleetConfig,
} from "./config.ts";
import {
  getAgentKeys,
  getDevice,
  insertReport,
  listDevices,
  openFleetDb,
  recordPull,
  type DeviceRow,
} from "./db.ts";
import { LedgerPoller } from "./ledger.ts";
import { MagpieAdminClient } from "./magpie-admin.ts";
import { computeDesiredVersion, ModelCatalogService, type DesiredPayload } from "./models.ts";
import { buildOverview, queryReports, queryRequests } from "./overview.ts";

function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

function generateDeviceToken(): { token: string; hash: string; fp: string } {
  const token = crypto.randomBytes(32).toString("base64url");
  const hash = sha256Hex(token);
  return { token, hash, fp: hash.slice(0, 12) };
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
  } catch {
    return false;
  }
}

function isLoopbackIp(ip: string | undefined | null): boolean {
  if (!ip) return false;
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
}

function jsonResponse(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

function isJsonContentType(req: Request): boolean {
  const ct = (req.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  return ct === "application/json";
}

function hasBrowserFetchHeaders(req: Request): boolean {
  return Boolean(
    req.headers.get("origin") !== null ||
      req.headers.get("sec-fetch-site") !== null ||
      req.headers.get("sec-fetch-mode") !== null ||
      req.headers.get("sec-fetch-dest") !== null,
  );
}

export function createFleetApp(cfgOverride?: Partial<FleetConfig>) {
  const cfg: FleetConfig = { ...loadConfig(), ...(cfgOverride || {}) };
  const db = openFleetDb(cfg.dbPath);
  const magpieAdmin = new MagpieAdminClient(cfg);
  const modelsSvc = new ModelCatalogService(cfg);
  const poller = new LedgerPoller(db, cfg);

function authenticateDevice(req: Request): DeviceRow | null {
  const auth = req.headers.get("authorization") || "";
  if (!auth.startsWith("Bearer ")) return null;
  const token = auth.slice(7).trim();
  if (!token || token.length < 32) return null;
  const candidateHash = sha256Hex(token);
  for (const d of listDevices(db)) {
    if (timingSafeHexEqual(candidateHash, d.token_hash)) {
      return d;
    }
  }
  return null;
}

async function handleDesired(device: DeviceRow): Promise<Response> {
  const keys = getAgentKeys(db, device.name);
  const mcpKeys: Record<string, string> = {};
  for (const k of keys) {
    mcpKeys[k.agent] = k.secret;
  }
  const hubUrl = `${cfg.magpiePublicUrl}/mcp/magpie/hub`;
  const models = await modelsSvc.resolveForDevice(device.name, true);
  const generatedAt = new Date().toISOString();
  const version = computeDesiredVersion({
    device: device.name,
    models,
    mcp: { serverName: "magpie", url: hubUrl, keys: mcpKeys },
  });
  recordPull(db, device.name, version, generatedAt);
  const payload: DesiredPayload = {
    version,
    device: device.name,
    generatedAt,
    models,
    mcp: {
      serverName: "magpie",
      url: hubUrl,
      keys: mcpKeys,
    },
  };
  return jsonResponse(payload);
}

async function handlePostReport(req: Request, device: DeviceRow): Promise<Response> {
  let body: any;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse({ error: "Body must be a JSON object" }, 400);
  }
  const result = body.result;
  if (!["ok", "partial", "error"].includes(result)) {
    return jsonResponse({ error: "result must be ok, partial, or error" }, 400);
  }
  if (!Array.isArray(body.targets)) {
    return jsonResponse({ error: "targets must be an array" }, 400);
  }
  const id = insertReport(db, {
    device: device.name,
    receivedAt: new Date().toISOString(),
    cliVersion: typeof body.cliVersion === "string" ? body.cliVersion.slice(0, 64) : null,
    version: typeof body.version === "string" ? body.version.slice(0, 128) : null,
    startedAt: typeof body.startedAt === "string" ? body.startedAt.slice(0, 64) : null,
    durationMs: typeof body.durationMs === "number" && Number.isFinite(body.durationMs) ? Math.max(0, Math.floor(body.durationMs)) : null,
    dryRun: Boolean(body.dryRun),
    result,
    error: typeof body.error === "string" ? body.error.slice(0, 1000) : null,
    targets: body.targets.slice(0, 100),
  });
  return jsonResponse({ ok: true, id }, 201);
}

async function handleAdminAddDevice(req: Request): Promise<Response> {
  let body: any;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!DEVICE_NAME_RE.test(name)) {
    return jsonResponse({ error: "Device name must match ^[a-z][a-z0-9-]{0,31}$" }, 400);
  }
  if (getDevice(db, name)) {
    return jsonResponse({ error: `Device '${name}' already exists` }, 409);
  }
  const rawAgents: unknown[] = Array.isArray(body?.agents) && body.agents.length > 0
    ? body.agents
    : [...DEFAULT_AGENTS];
  const agents: string[] = [];
  for (const a of rawAgents) {
    if (typeof a !== "string" || !AGENT_NAME_RE.test(a.trim())) {
      return jsonResponse({ error: `Invalid agent name: ${String(a)}` }, 400);
    }
    const clean = a.trim();
    if (!agents.includes(clean)) agents.push(clean);
  }

  let deviceMcpServers: string[];
  try {
    if (body?.mcpServers !== undefined) {
      if (!Array.isArray(body.mcpServers) && typeof body.mcpServers !== "string") {
        return jsonResponse({ error: "mcpServers must be an array or comma-separated string" }, 400);
      }
      deviceMcpServers = parseMcpServers(body.mcpServers);
    } else {
      deviceMcpServers = cfg.mcpServers;
    }
  } catch (err) {
    return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 400);
  }

  const createdMagpieKeys: Array<{ agent: string; id: string; keyName: string; secret: string }> = [];
  try {
    for (const agent of agents) {
      const keyName = `${name}/${agent}`;
      const { id, secret } = await magpieAdmin.createMcpOnlyKey(keyName, deviceMcpServers);
      createdMagpieKeys.push({ agent, id, keyName, secret });
    }
  } catch (err) {
    for (const k of createdMagpieKeys) {
      await magpieAdmin.removeKey(k.id).catch(() => {});
    }
    const msg = err instanceof Error ? err.message : String(err);
    return jsonResponse({ error: `Failed to provision magpie keys: ${msg}` }, 502);
  }

  const { hash, fp } = generateDeviceToken();
  const now = new Date().toISOString();
  const tx = db.transaction(() => {
    db.query(
      `INSERT INTO devices (name, token_hash, token_fp, agents_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(name, hash, fp, JSON.stringify(agents), now, now);
    const insKey = db.query(
      `INSERT INTO agent_keys (device, agent, magpie_key_id, magpie_key_name, secret, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const k of createdMagpieKeys) {
      insKey.run(name, k.agent, k.id, k.keyName, k.secret, now);
    }
  });
  try {
    tx();
  } catch (err) {
    for (const k of createdMagpieKeys) {
      await magpieAdmin.removeKey(k.id).catch(() => {});
    }
    const msg = err instanceof Error ? err.message : String(err);
    return jsonResponse({ error: `Failed to save device: ${msg}` }, 500);
  }

  return jsonResponse(
    {
      device: name,
      agents,
      tokenFp: fp,
      keysProvisioned: createdMagpieKeys.length,
      createdAt: now,
    },
    201,
  );
}

function handleAdminListDevices(): Response {
  const devices = listDevices(db).map((d) => {
    let agents: string[] = [];
    try {
      agents = JSON.parse(d.agents_json);
    } catch {}
    const keys = getAgentKeys(db, d.name);
    return {
      device: d.name,
      agents,
      tokenFp: d.token_fp,
      keysProvisioned: keys.length,
      createdAt: d.created_at,
      updatedAt: d.updated_at,
      lastPullAt: d.last_pull_at,
      lastPullVersion: d.last_pull_version,
    };
  });
  return jsonResponse({ devices });
}

async function handleAdminRevokeDevice(name: string): Promise<Response> {
  const dev = getDevice(db, name);
  if (!dev) {
    return jsonResponse({ error: `Unknown device '${name}'` }, 404);
  }
  const keys = getAgentKeys(db, name);
  const warnings: string[] = [];
  for (const k of keys) {
    try {
      await magpieAdmin.removeKey(k.magpie_key_id);
    } catch (err) {
      warnings.push(`${k.magpie_key_name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  db.query("DELETE FROM devices WHERE name = ?").run(name);
  return jsonResponse({
    device: name,
    revoked: true,
    keysRemoved: keys.length,
    ...(warnings.length ? { warnings } : {}),
  });
}

function handleAdminBundleDevice(name: string): Response {
  const dev = getDevice(db, name);
  if (!dev) {
    return jsonResponse({ error: `Unknown device '${name}'` }, 404);
  }
  // Only token sha256 hashes are stored, so issuing a bundle always rotates the device token.
  const { token, hash, fp } = generateDeviceToken();
  const now = new Date().toISOString();
  db.query("UPDATE devices SET token_hash = ?, token_fp = ?, updated_at = ? WHERE name = ?").run(
    hash,
    fp,
    now,
    name,
  );
  // Strictly ONE compact JSON line.
  return new Response(
    JSON.stringify({
      fleetUrl: cfg.fleetPublicUrl,
      device: name,
      token,
    }),
    {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      },
    },
  );
}

const STATIC_MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
};

const SERVICE_BRIDGE_JS = `(() => {
  const themed = [];
  const watched = [];
  let themeState = { dark: matchMedia("(prefers-color-scheme: dark)").matches, lang: navigator.language || "en", tokens: {}, wall: false };
  function paint(t) {
    if (!t) return;
    themeState = t;
    const root = document.documentElement;
    root.dataset.theme = t.dark ? "dark" : "light";
    root.style.colorScheme = t.dark ? "dark" : "light";
    if (t.lang) root.lang = t.lang;
    for (const [k, v] of Object.entries(t.tokens || {})) {
      if (v) root.style.setProperty("--magpie-" + k, v);
    }
    if (t.wall) {
      root.style.background = "transparent";
      if (document.body) document.body.style.background = "transparent";
    }
  }
  let resolveReady;
  const ready = new Promise((r) => { resolveReady = r; });
  let settled = false;
  const finish = (t) => {
    if (t) paint(t);
    if (!settled) { settled = true; resolveReady(themeState); }
  };
  window.addEventListener("message", (ev) => {
    const d = ev.data;
    if (!d || d.magpie !== 1) return;
    if (d.id === 1 && d.result) {
      finish(d.result.theme || d.result);
      return;
    }
    if (d.event === "theme" && d.data) {
      paint(d.data);
      for (const fn of themed) { try { fn(d.data); } catch {} }
    } else if (d.event === "visibility" && d.data) {
      window.magpie.visible = Boolean(d.data.visible);
      for (const fn of watched) { try { fn(window.magpie.visible); } catch {} }
    }
  });
  window.magpie = {
    __magpieServiceMode: true,
    ready,
    get theme() { return themeState; },
    service: new URL("./", location.href).href,
    visible: true,
    onTheme(fn) { themed.push(fn); },
    onVisibility(fn) { watched.push(fn); },
  };
  if (window.parent && window.parent !== window) {
    try { window.parent.postMessage({ magpie: 1, id: 1, method: "hello" }, "*"); } catch {}
    setTimeout(() => finish(themeState), 400);
  } else {
    finish(themeState);
  }
})();
`;

function serveDashboardStatic(pathname: string): Response {
  if (pathname === "/_magpie/bridge.js") {
    return new Response(SERVICE_BRIDGE_JS, {
      status: 200,
      headers: {
        "Content-Type": "text/javascript; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  if (rel.includes("..") || rel.includes("\\") || !STATIC_MIME[path.extname(rel)]) {
    return new Response("Not Found", { status: 404 });
  }
  const filePath = path.resolve(cfg.pageDir, rel);
  if (!filePath.startsWith(path.resolve(cfg.pageDir) + path.sep)) {
    return new Response("Not Found", { status: 404 });
  }
  if (!fs.existsSync(filePath)) {
    return new Response("Not Found", { status: 404 });
  }
  const bytes = fs.readFileSync(filePath);
  const headers: Record<string, string> = {
    "Content-Type": STATIC_MIME[path.extname(rel)],
    "Cache-Control": "no-store",
  };
  if (rel === "index.html") {
    // Magpie's servePageService expands 'self' to the page service URL so the
    // sandboxed iframe can fetch relative api/ui/* endpoints without connect-src errors.
    headers["Content-Security-Policy"] =
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'";
  }
  return new Response(bytes, { status: 200, headers });
}

async function handleRequest(req: Request, isTrustedLocal: boolean, viaAdminSocket = false): Promise<Response> {
  const url = new URL(req.url);
  const p = url.pathname;

  if (p === "/healthz" && req.method === "GET") {
    if (!isTrustedLocal) return jsonResponse({ error: "Forbidden" }, 403);
    return jsonResponse({ ok: true, time: new Date().toISOString() });
  }

  // CLI endpoints: require device Bearer token (allowed from LAN and loopback).
  if (p.startsWith("/api/v1/")) {
    const dev = authenticateDevice(req);
    if (!dev) return jsonResponse({ error: "Unauthorized" }, 401);
    if (p === "/api/v1/desired" && req.method === "GET") {
      return await handleDesired(dev);
    }
    if (p === "/api/v1/reports" && req.method === "POST") {
      return await handlePostReport(req, dev);
    }
    return jsonResponse({ error: "Not Found" }, 404);
  }

  // Dashboard endpoints: strictly loopback / Unix socket only.
  if (p.startsWith("/api/ui/")) {
    if (!isTrustedLocal) return jsonResponse({ error: "Forbidden (loopback only)" }, 403);
    const origin = req.headers.get("origin");
    if (origin !== null && origin !== "null") {
      return jsonResponse({ error: "Forbidden origin" }, 403);
    }
    // Magpie serves the page sandboxed (opaque `null` origin), so even its relative
    // fetches are cross-origin to the browser and need an explicit CORS grant.
    const ui = { "Access-Control-Allow-Origin": "*" };
    if (p === "/api/ui/overview" && req.method === "GET") {
      const overview = await buildOverview(db, cfg, modelsSvc, poller);
      return jsonResponse(overview, 200, ui);
    }
    if (p === "/api/ui/reports" && req.method === "GET") {
      const device = url.searchParams.get("device") || "";
      const limit = Number(url.searchParams.get("limit") || "50");
      return jsonResponse(queryReports(db, device, limit), 200, ui);
    }
    if (p === "/api/ui/requests" && req.method === "GET") {
      const device = url.searchParams.get("device") || undefined;
      const agent = url.searchParams.get("agent") || undefined;
      const kind = url.searchParams.get("kind") || undefined;
      const limit = Number(url.searchParams.get("limit") || "100");
      return jsonResponse(queryRequests(db, { device, agent, kind, limit }), 200, ui);
    }
    return jsonResponse({ error: "Not Found" }, 404, ui);
  }

  // Admin endpoints: strictly Unix domain socket only (never exposed on TCP).
  if (p.startsWith("/api/admin/")) {
    if (!viaAdminSocket) return jsonResponse({ error: "Not Found" }, 404);
    if (hasBrowserFetchHeaders(req)) {
      return jsonResponse({ error: "Forbidden browser request on admin socket" }, 403);
    }
    if (p === "/api/admin/devices" && req.method === "GET") {
      return handleAdminListDevices();
    }
    if (p === "/api/admin/devices" && req.method === "POST") {
      if (!isJsonContentType(req)) {
        return jsonResponse({ error: "Content-Type must be application/json" }, 415);
      }
      return await handleAdminAddDevice(req);
    }
    const bundleMatch = p.match(/^\/api\/admin\/devices\/([a-z][a-z0-9-]{0,31})\/bundle$/);
    if (bundleMatch && req.method === "POST") {
      return handleAdminBundleDevice(bundleMatch[1]);
    }
    const devMatch = p.match(/^\/api\/admin\/devices\/([a-z][a-z0-9-]{0,31})$/);
    if (devMatch && req.method === "DELETE") {
      return await handleAdminRevokeDevice(devMatch[1]);
    }
    return jsonResponse({ error: "Not Found" }, 404);
  }

  // Static dashboard UI served on loopback for magpie's _magpie/service/ reverse proxy.
  if (req.method === "GET" && (p === "/" || p === "/index.html" || p === "/app.js" || p === "/style.css" || p === "/icon.svg" || p === "/_magpie/bridge.js")) {
    if (!isTrustedLocal) return new Response("Forbidden", { status: 403 });
    return serveDashboardStatic(p);
  }

  return jsonResponse({ error: "Not Found" }, 404);
}

  return {
    cfg,
    db,
    poller,
    handleRequest,
    close() {
      poller.stop();
      db.close();
    },
  };
}

if (import.meta.main) {
  const app = createFleetApp();
  const { cfg, poller } = app;
  const loopbackHost = (host: string) =>
    host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  const hasTls = Boolean(cfg.tlsCertFile && cfg.tlsKeyFile);

  let tls: { cert: string; key: string } | undefined;
  if (Boolean(cfg.tlsCertFile) !== Boolean(cfg.tlsKeyFile)) {
    app.close();
    throw new Error("FLEET_TLS_CERT_FILE and FLEET_TLS_KEY_FILE must be configured together");
  }
  if (cfg.listenLan) {
    if (!hasTls) {
      app.close();
      throw new Error("FLEET_LISTEN_LAN=1 requires TLS (FLEET_TLS_CERT_FILE + FLEET_TLS_KEY_FILE)");
    }
    const fleet = new URL(cfg.fleetPublicUrl);
    const magpie = new URL(cfg.magpiePublicUrl);
    if (fleet.protocol !== "https:" || loopbackHost(fleet.hostname)) {
      app.close();
      throw new Error("FLEET_LISTEN_LAN=1 requires non-loopback https:// FLEET_PUBLIC_URL");
    }
    if (magpie.protocol !== "https:" || loopbackHost(magpie.hostname)) {
      app.close();
      throw new Error("FLEET_LISTEN_LAN=1 requires non-loopback https:// MAGPIE_PUBLIC_URL");
    }
  }
  if (hasTls) {
    tls = {
      cert: fs.readFileSync(cfg.tlsCertFile!, "utf8"),
      key: fs.readFileSync(cfg.tlsKeyFile!, "utf8"),
    };
  }

  const hostname = cfg.listenLan ? "0.0.0.0" : "127.0.0.1";
  const tcpServer = Bun.serve({
    hostname,
    port: cfg.port,
    ...(tls ? { tls } : {}),
    fetch(req, server) {
      const peer = server.requestIP(req)?.address;
      return app.handleRequest(req, isLoopbackIp(peer), false);
    },
  });
  if (!process.env.FLEET_PUBLIC_URL) {
    cfg.fleetPublicUrl = `${tls ? "https" : "http"}://127.0.0.1:${tcpServer.port}`;
  }

  let unixServer: ReturnType<typeof Bun.serve> | null = null;
  if (cfg.adminSockPath) {
    fs.mkdirSync(path.dirname(cfg.adminSockPath), { recursive: true, mode: 0o700 });
    try { fs.chmodSync(path.dirname(cfg.adminSockPath), 0o700); } catch {}
    try {
      fs.unlinkSync(cfg.adminSockPath);
    } catch {}
    unixServer = Bun.serve({
      unix: cfg.adminSockPath,
      fetch(req) {
        return app.handleRequest(req, true, true);
      },
    });
    try {
      fs.chmodSync(cfg.adminSockPath, 0o600);
    } catch {}
  }

  poller.start();

  console.log(
    `magpie-fleet listening on ${hostname}:${tcpServer.port}${cfg.adminSockPath ? ` and unix:${cfg.adminSockPath}` : ""}`,
  );

  function shutdown() {
    tcpServer.stop(true);
    unixServer?.stop(true);
    if (cfg.adminSockPath) {
      try {
        fs.unlinkSync(cfg.adminSockPath);
      } catch {}
    }
    app.close();
    process.exit(0);
  }

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
