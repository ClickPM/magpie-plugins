import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_AGENTS } from "../src/config.ts";
import { createFleetApp } from "../src/index.ts";

let tmpDir: string;
let fakeMagpie: ReturnType<typeof Bun.serve>;
let magpieKeys: Map<string, { id: string; name: string; models?: string[]; mcp?: string[] }>;
let keySeq = 0;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-fleet-test-"));
  magpieKeys = new Map();
  keySeq = 0;
  fs.writeFileSync(path.join(tmpDir, "admin-key"), "sk-admin-test-key\n", { mode: 0o600 });

  fakeMagpie = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v1/magpie/admin/gateway-keys" && req.method === "GET") {
        return Response.json({ keys: [...magpieKeys.values()] });
      }
      if (url.pathname === "/v1/magpie/admin/gateway-keys/add-key" && req.method === "POST") {
        const body: any = await req.json();
        const id = `key-${++keySeq}`;
        const secret = `sk-magpie-${id}-${"x".repeat(24)}`;
        magpieKeys.set(id, { id, name: body.name });
        return Response.json({ keys: [...magpieKeys.values()], secret });
      }
      if (url.pathname === "/v1/magpie/admin/gateway-keys/models-key" && req.method === "POST") {
        const body: any = await req.json();
        const k = magpieKeys.get(body.key);
        if (k) k.models = body.models;
        return Response.json({ ok: true });
      }
      if (url.pathname === "/v1/magpie/admin/gateway-keys/mcp-key" && req.method === "POST") {
        const body: any = await req.json();
        const k = magpieKeys.get(body.key);
        if (k) k.mcp = body.mcp;
        return Response.json({ ok: true });
      }
      if (url.pathname === "/v1/magpie/admin/gateway-keys/remove-key" && req.method === "POST") {
        const body: any = await req.json();
        magpieKeys.delete(body.key);
        return Response.json({ ok: true });
      }
      return new Response("Not Found", { status: 404 });
    },
  });
});

afterEach(() => {
  fakeMagpie.stop(true);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("magpie-fleet security hardening", () => {
  test("DEFAULT_AGENTS includes all 9 CLI clients including zed", () => {
    expect(DEFAULT_AGENTS).toContain("zed");
    expect(DEFAULT_AGENTS.length).toBe(9);
  });

  test("DB directory is 0700 and SQLite files are 0600", () => {
    const dbDir = path.join(tmpDir, "dbdir");
    const dbPath = path.join(dbDir, "fleet.db");
    const app = createFleetApp({
      dbPath,
      adminSockPath: path.join(tmpDir, "admin.sock"),
      adminKeyFile: path.join(tmpDir, "admin-key"),
      modelKeysFile: path.join(tmpDir, "missing-model-keys.json"),
      magpieLocalUrl: `http://127.0.0.1:${fakeMagpie.port}`,
    });
    try {
      expect(fs.statSync(dbDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600);
      for (const side of [`${dbPath}-wal`, `${dbPath}-shm`]) {
        if (fs.existsSync(side)) {
          expect(fs.statSync(side).mode & 0o777).toBe(0o600);
        }
      }
    } finally {
      app.close();
    }
  });

  test("admin API is socket-only (404 on TCP), rejects browser headers and non-JSON POST", async () => {
    const app = createFleetApp({
      dbPath: path.join(tmpDir, "fleet.db"),
      adminSockPath: path.join(tmpDir, "admin.sock"),
      adminKeyFile: path.join(tmpDir, "admin-key"),
      modelKeysFile: path.join(tmpDir, "missing-model-keys.json"),
      magpieLocalUrl: `http://127.0.0.1:${fakeMagpie.port}`,
    });
    try {
      // Loopback TCP request to admin returns 404
      const tcpRes = await app.handleRequest(new Request("http://127.0.0.1:3431/api/admin/devices"), true, false);
      expect(tcpRes.status).toBe(404);

      // Admin socket rejects Origin / Sec-Fetch-* headers
      const originRes = await app.handleRequest(
        new Request("http://localhost/api/admin/devices", {
          method: "POST",
          headers: { Origin: "https://evil.example", "Content-Type": "application/json" },
          body: JSON.stringify({ name: "csrf" }),
        }),
        true,
        true,
      );
      expect(originRes.status).toBe(403);

      // Admin socket rejects text/plain POST
      const plainRes = await app.handleRequest(
        new Request("http://localhost/api/admin/devices", {
          method: "POST",
          headers: { "Content-Type": "text/plain" },
          body: JSON.stringify({ name: "plain" }),
        }),
        true,
        true,
      );
      expect(plainRes.status).toBe(415);
    } finally {
      app.close();
    }
  });

  test("device add leaves mcp list open by default (or applies explicit mcpServers) and revoke deletes only recorded key IDs", async () => {
    // Pre-existing user-created key sharing the "<device>/" prefix
    magpieKeys.set("user-manual-key", { id: "user-manual-key", name: "laptop/personal" });

    const app = createFleetApp({
      dbPath: path.join(tmpDir, "fleet.db"),
      adminSockPath: path.join(tmpDir, "admin.sock"),
      adminKeyFile: path.join(tmpDir, "admin-key"),
      modelKeysFile: path.join(tmpDir, "missing-model-keys.json"),
      magpieLocalUrl: `http://127.0.0.1:${fakeMagpie.port}`,
    });
    try {
      const addRes = await app.handleRequest(
        new Request("http://localhost/api/admin/devices", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: "laptop", agents: ["claude", "zed"] }),
        }),
        true,
        true,
      );
      expect(addRes.status).toBe(201);

      const claudeKey = [...magpieKeys.values()].find((k) => k.name === "laptop/claude");
      const zedKey = [...magpieKeys.values()].find((k) => k.name === "laptop/zed");
      expect(claudeKey?.models).toEqual(["-"]);
      expect(claudeKey?.mcp).toBeUndefined();
      expect(zedKey?.models).toEqual(["-"]);
      expect(zedKey?.mcp).toBeUndefined();

      const scopedRes = await app.handleRequest(
        new Request("http://localhost/api/admin/devices", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: "scoped", agents: ["claude"], mcpServers: ["github", "fs/read"] }),
        }),
        true,
        true,
      );
      expect(scopedRes.status).toBe(201);
      const scopedKey = [...magpieKeys.values()].find((k) => k.name === "scoped/claude");
      expect(scopedKey?.models).toEqual(["-"]);
      expect(scopedKey?.mcp).toEqual(["github", "fs/read"]);

      const revokeRes = await app.handleRequest(
        new Request("http://localhost/api/admin/devices/laptop", { method: "DELETE" }),
        true,
        true,
      );
      expect(revokeRes.status).toBe(200);
      expect(magpieKeys.has("user-manual-key")).toBe(true);
      expect([...magpieKeys.values()].some((k) => k.name === "laptop/claude")).toBe(false);
      expect([...magpieKeys.values()].some((k) => k.name === "laptop/zed")).toBe(false);
    } finally {
      app.close();
    }
  });
});
