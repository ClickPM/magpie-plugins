import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { loadSettings, scrubSecrets } from "../config.ts";
import type { McpContent, McpServerDef } from "../mcp-http.ts";
import { storeFile } from "../media-store.ts";
import { safeFetchPublic, type FetchFn, type LookupFn } from "../safe-fetch.ts";

export const GEMINI_API_VERSION = "v0.7.0";
const RELEASE_BASE = "https://github.com/google-gemini/gemini-api-cli/releases/download";

export function geminiApiBinaryPath(dataDir: string): string | null {
  const local = path.join(dataDir, "bin", "gemini-api");
  if (fs.existsSync(local)) return local;
  return null;
}

export async function installGeminiApiBinary(dataDir: string): Promise<{ version: string }> {
  const tarballUrl = `${RELEASE_BASE}/${GEMINI_API_VERSION}/gemini-api_Linux_x86_64.tar.gz`;
  const checksumsUrl = `${RELEASE_BASE}/${GEMINI_API_VERSION}/checksums.txt`;
  const [tarRes, sumRes] = await Promise.all([
    fetch(tarballUrl, { signal: AbortSignal.timeout(180000) }),
    fetch(checksumsUrl, { signal: AbortSignal.timeout(30000) }),
  ]);
  if (!tarRes.ok) throw new Error(`gemini-api tarball HTTP ${tarRes.status}`);
  if (!sumRes.ok) throw new Error(`gemini-api checksums HTTP ${sumRes.status}`);
  const buf = Buffer.from(await tarRes.arrayBuffer());
  const checksums = await sumRes.text();
  const line = checksums.split(/\r?\n/).find((l) => l.includes("gemini-api_Linux_x86_64.tar.gz"));
  const expected = line?.trim().split(/\s+/)[0];
  if (!expected) throw new Error("checksum for Linux x86_64 tarball not found in checksums.txt");
  const actual = crypto.createHash("sha256").update(buf).digest("hex");
  if (actual !== expected.toLowerCase()) throw new Error("gemini-api tarball sha256 mismatch");

  const binDir = path.join(dataDir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const tmpTar = path.join(binDir, `gemini-api-${process.pid}.tar.gz`);
  fs.writeFileSync(tmpTar, buf);
  const tmpBin = path.join(binDir, `gemini-api-${process.pid}.tmp`);
  try {
    const listing = spawnSync("tar", ["-tzf", tmpTar], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
    if (listing.status !== 0) {
      throw new Error("failed to list gemini-api tarball contents");
    }
    const member = (listing.stdout || "").split(/\r?\n/).find((l) => /(?:^|\/)gemini-api$/.test(l.trim()));
    if (!member) {
      throw new Error("gemini-api binary member not found in tarball");
    }
    const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-gemini-install-"));
    try {
      const untar = spawnSync("tar", ["-xzf", tmpTar, "-C", extractDir, member.trim()], { encoding: "utf8" });
      if (untar.status !== 0) {
        throw new Error(`failed to extract gemini-api member: ${(untar.stderr || "").slice(0, 200)}`);
      }
      const extracted = path.join(extractDir, member.trim());
      if (!fs.existsSync(extracted) || fs.statSync(extracted).size === 0) {
        throw new Error("extracted gemini-api binary missing or empty");
      }
      fs.copyFileSync(extracted, tmpBin);
      fs.chmodSync(tmpBin, 0o755);
      fs.renameSync(tmpBin, path.join(binDir, "gemini-api"));
    } finally {
      try {
        fs.rmSync(extractDir, { recursive: true, force: true });
      } catch {}
    }
  } finally {
    try {
      fs.unlinkSync(tmpTar);
    } catch {}
  }
  const ver = spawnSync(path.join(binDir, "gemini-api"), ["--version"], {
    encoding: "utf8",
    timeout: 8000,
  });
  if (ver.status !== 0) {
    throw new Error(`gemini-api --version failed: ${(ver.stderr || "").slice(0, 200)}`);
  }
  const m = `${ver.stdout}${ver.stderr}`.match(/(v?\d+\.\d+\.\d+)/);
  return { version: m ? m[1] : "unknown" };
}

// ---- Key pool ------------------------------------------------------------

interface KeyState {
  key: string;
  restedUntil: number;
}

const keyPoolState = new Map<string, number>();

export function resolveGeminiKeys(configKeys: string[]): string[] {
  if (configKeys.length > 0) return configKeys;
  const envKey = (process.env.GEMINI_API_KEY || "").trim();
  return envKey ? [envKey] : [];
}

export function pickGeminiKey(keys: string[], now = Date.now()): string | null {
  const available = keys.filter((k) => (keyPoolState.get(k) || 0) <= now);
  if (available.length === 0) return null;
  // Round-robin-ish: pick the key whose rest ended longest ago / never failed.
  available.sort((a, b) => (keyPoolState.get(a) || 0) - (keyPoolState.get(b) || 0));
  return available[0];
}

export function restGeminiKey(key: string, now = Date.now()): void {
  keyPoolState.set(key, now + 5 * 60 * 1000);
}

export function resetGeminiKeyPool(): void {
  keyPoolState.clear();
}

// ---- Safe input resolver ---------------------------------------------------

const INLINE_AUDIO_CAP = 2 * 1024 * 1024;
const INLINE_IMAGE_CAP = 4 * 1024 * 1024;

const YOUTUBE_RE = /^https:\/\/(www\.)?(youtube\.com\/(watch|shorts)\S*|youtu\.be\/\S+)$/i;

export async function resolveCliInput(
  input: string,
  tempDir: string,
  timeoutMs = 30000,
  opts?: { lookupFn?: LookupFn; fetchFn?: FetchFn },
): Promise<string> {
  const value = String(input || "").trim();
  if (!value) throw new Error("empty input");

  // files/<id> URIs reference previously uploaded Gemini Files: pass verbatim.
  if (/^files\/[A-Za-z0-9_\-]+$/.test(value)) {
    return value;
  }
  // YouTube URLs are fetched server-side by the Gemini API: pass verbatim.
  if (YOUTUBE_RE.test(value)) {
    return value;
  }
  if (value.startsWith("data:")) {
    const m = value.match(/^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,(.+)$/is);
    if (!m) throw new Error("invalid data URI input");
    const buf = Buffer.from(m[2].replace(/\s/g, ""), "base64");
    if (buf.byteLength === 0) throw new Error("empty data URI input");
    if (buf.byteLength > 25 * 1024 * 1024) throw new Error("data URI input too large (>25 MiB)");
    const ext = m[1].split("/")[1].replace(/[^a-z0-9]/gi, "").slice(0, 8) || "bin";
    const file = path.join(tempDir, `input-${crypto.randomBytes(6).toString("hex")}.${ext}`);
    fs.writeFileSync(file, buf, { mode: 0o600 });
    return file;
  }
  if (/^https?:\/\//i.test(value)) {
    const res = await safeFetchPublic(value, {
      timeoutMs,
      lookupFn: opts?.lookupFn,
      fetchFn: opts?.fetchFn,
    });
    if (!res.ok) throw new Error(`input download HTTP ${res.status}`);
    const mime = (res.headers.get("content-type") || "application/octet-stream").split(";")[0].trim();
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > 25 * 1024 * 1024) throw new Error("downloaded input too large (>25 MiB)");
    const ext = mime.split("/")[1]?.replace(/[^a-z0-9]/gi, "").slice(0, 8) || "bin";
    const file = path.join(tempDir, `input-${crypto.randomBytes(6).toString("hex")}.${ext}`);
    fs.writeFileSync(file, buf, { mode: 0o600 });
    return file;
  }
  // Never allow arbitrary local server paths: prevents reading host files.
  throw new Error(`input not allowed (must be files/<id>, YouTube URL, data URI, or public http(s) URL): ${value.slice(0, 60)}`);
}

export async function resolveCliInputs(inputs: unknown, tempDir: string): Promise<string[]> {
  if (!Array.isArray(inputs)) return [];
  if (inputs.length > 8) throw new Error("at most 8 inputs");
  const out: string[] = [];
  for (const item of inputs) {
    out.push(await resolveCliInput(String(item), tempDir));
  }
  return out;
}

// ---- CLI arg construction --------------------------------------------------

function pushIf(args: string[], flag: string, value: unknown): void {
  if (typeof value === "string" && value.trim()) {
    args.push(flag, value.trim());
  }
}

function pushBool(args: string[], flag: string, value: unknown): void {
  if (value === true) args.push(flag);
}

function bodyArg(args: string[], value: unknown): void {
  if (value === undefined || value === null) return;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return;
    // gemini-api treats `@path` in --body as a local file read; reject non-JSON strings.
    if (trimmed.startsWith("@")) {
      throw new Error("body must be inline JSON, not a @file path");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error("body string must be valid JSON");
    }
    args.push("--body", JSON.stringify(parsed));
  } else if (typeof value === "object") {
    args.push("--body", JSON.stringify(value));
  }
}

export function insertFlagsBeforeDoubleDash(argv: string[], extraFlags: string[]): string[] {
  if (extraFlags.length === 0) return argv.slice();
  const dd = argv.indexOf("--");
  if (dd === -1) return [...argv, ...extraFlags];
  return [...argv.slice(0, dd), ...extraFlags, ...argv.slice(dd)];
}

const MANAGE_SUBCOMMANDS: Record<string, readonly string[]> = {
  environments: ["list", "get", "create", "delete", "files"],
  triggers: ["list", "get", "list-executions", "run", "update", "delete"],
  whoami: [],
};

const MANAGE_ALLOWED_FLAGS = new Set([
  "--all",
  "--max-pages",
  "--mode",
  "--page-size",
  "--page-token",
  "--id",
  "--custom-config",
  "--env",
  "--from-environment",
  "--network",
  "--sources",
  "--system-instruction",
  "--filter",
  "--display-name",
  "--status",
  "--output-format",
  "--jq",
]);

export interface BuildArgsResult {
  argv: string[];
  inputsToResolve: string[];
}

const COMMON_TAIL = (args: string[], a: Record<string, unknown>) => {
  pushBool(args, "--dry-run", a.dry_run);
  pushBool(args, "--schema", a.schema_only);
};

// --stdin is a boolean flag telling the CLI to read piped stdin (the text
// itself is piped by runCli); it does NOT take the text as a value.
function pushStdin(args: string[], a: Record<string, unknown>): void {
  if (typeof a.stdin_text === "string" && a.stdin_text.length > 0) {
    args.push("--stdin");
  }
}

function pushMediaFlags(args: string[], a: Record<string, unknown>): void {
  pushIf(args, "--aspect-ratio", a.aspect_ratio);
  pushIf(args, "--mime-type", a.mime_type);
  pushIf(args, "--previous-interaction-id", a.previous_interaction_id);
  pushBool(args, "--raw-response", a.raw_response);
}

export function buildCliArgs(
  tool: string,
  a: Record<string, unknown>,
  defaultModel: string,
): BuildArgsResult {
  const argv: string[] = [];
  const inputsToResolve: string[] = Array.isArray(a.inputs) ? a.inputs.map((x) => String(x)) : [];
  const model = typeof a.model === "string" && a.model.trim() ? a.model.trim() : defaultModel;

  const pushInputs = () => {
    for (const raw of inputsToResolve) {
      argv.push("-i", raw);
    }
  };

  const pushPositional = (value: string) => {
    argv.push("--", value);
  };

  switch (tool) {
    case "generate": {
      argv.push("generate");
      if (model) argv.push("--model", model);
      pushInputs();
      pushIf(argv, "--system", a.system);
      pushStdin(argv, a);
      pushIf(argv, "--mime-type", a.mime_type);
      pushIf(argv, "--previous-interaction-id", a.previous_interaction_id);
      if (typeof a.output_format === "string" && ["pretty", "json", "toon"].includes(a.output_format)) {
        argv.push("--output-format", a.output_format);
      }
      pushIf(argv, "--jq", a.jq);
      // Unless explicitly requested (or a dry run), force non-streamed output
      // so stdout is clean JSON/text rather than chunked SSE noise.
      if (a.stream === true) argv.push("--stream");
      else if (a.dry_run !== true && a.schema_only !== true) argv.push("--stream=false");
      bodyArg(argv, a.body);
      COMMON_TAIL(argv, a);
      if (typeof a.prompt === "string" && a.prompt) pushPositional(a.prompt);
      break;
    }
    case "image": {
      argv.push("image");
      if (model) argv.push("--model", model);
      pushInputs();
      pushIf(argv, "--aspect-ratio", a.aspect_ratio);
      pushIf(argv, "--background", a.background);
      pushIf(argv, "--image-size", a.image_size);
      pushIf(argv, "--input-resolution", a.input_resolution);
      if (typeof a.mask === "string" && a.mask.trim()) {
        argv.push("--mask", a.mask.trim());
      }
      pushIf(argv, "--output-mime-type", a.output_mime_type);
      pushIf(argv, "--mime-type", a.mime_type);
      pushIf(argv, "--previous-interaction-id", a.previous_interaction_id);
      pushBool(argv, "--raw-response", a.raw_response);
      pushIf(argv, "--search", a.search);
      pushStdin(argv, a);
      pushIf(argv, "--task", a.task);
      pushIf(argv, "--thinking-level", a.thinking_level);
      bodyArg(argv, a.body);
      COMMON_TAIL(argv, a);
      if (typeof a.prompt === "string" && a.prompt) pushPositional(a.prompt);
      break;
    }
    case "tts": {
      argv.push("tts");
      pushIf(argv, "--voice", a.voice);
      pushIf(argv, "--voice-prompt", a.voice_prompt);
      pushIf(argv, "--style", a.style);
      pushIf(argv, "--multi-speaker", a.multi_speaker);
      if (model) argv.push("--model", model);
      bodyArg(argv, a.body);
      COMMON_TAIL(argv, a);
      if (typeof a.text === "string" && a.text) pushPositional(a.text);
      break;
    }
    case "music": {
      argv.push("music");
      if (model) argv.push("--model", model);
      bodyArg(argv, a.body);
      COMMON_TAIL(argv, a);
      if (typeof a.prompt === "string" && a.prompt) pushPositional(a.prompt);
      break;
    }
    case "video": {
      argv.push("video");
      if (model) argv.push("--model", model);
      pushInputs();
      pushBool(argv, "--async", a.async);
      pushMediaFlags(argv, a);
      pushIf(argv, "--resolution", a.resolution);
      pushIf(argv, "--resume", a.resume);
      if (typeof a.poll_interval === "string" && a.poll_interval.trim()) argv.push("--poll-interval", a.poll_interval.trim());
      else if (typeof a.poll_interval === "number") argv.push("--poll-interval", `${Math.floor(a.poll_interval)}s`);
      if (typeof a.poll_timeout === "string" && a.poll_timeout.trim()) argv.push("--poll-timeout", a.poll_timeout.trim());
      else if (typeof a.poll_timeout === "number") argv.push("--poll-timeout", `${Math.floor(a.poll_timeout)}s`);
      bodyArg(argv, a.body);
      COMMON_TAIL(argv, a);
      if (typeof a.prompt === "string" && a.prompt) pushPositional(a.prompt);
      break;
    }
    case "analyze": {
      argv.push("analyze");
      pushInputs();
      pushIf(argv, "--mime-type", a.mime_type);
      if (model) argv.push("--model", model);
      pushIf(argv, "--system", a.system);
      pushStdin(argv, a);
      if (typeof a.output_format === "string" && ["pretty", "json", "toon"].includes(a.output_format)) {
        argv.push("--output-format", a.output_format);
      }
      COMMON_TAIL(argv, a);
      if (typeof a.question === "string" && a.question) pushPositional(a.question);
      break;
    }
    case "decide": {
      argv.push("decide");
      pushInputs();
      pushIf(argv, "--mime-type", a.mime_type);
      if (model) argv.push("--model", model);
      pushStdin(argv, a);
      if (typeof a.output_format === "string" && ["pretty", "json", "toon"].includes(a.output_format)) {
        argv.push("--output-format", a.output_format);
      }
      pushIf(argv, "--jq", a.jq);
      bodyArg(argv, a.body);
      COMMON_TAIL(argv, a);
      if (typeof a.question === "string" && a.question) pushPositional(a.question);
      break;
    }
    case "transcribe": {
      argv.push("transcribe");
      pushInputs();
      if (typeof a.format === "string" && ["md", "text", "json", "srt"].includes(a.format)) {
        argv.push("--format", a.format);
      }
      if (model) argv.push("--model", model);
      pushBool(argv, "--no-speakers", a.no_speakers);
      pushBool(argv, "--no-timestamps", a.no_timestamps);
      pushIf(argv, "--mime-type", a.mime_type);
      COMMON_TAIL(argv, a);
      break;
    }
    case "agent": {
      const action = String(a.action || "");
      const allowed = ["run", "status", "cancel", "delete-interaction", "create", "list", "get", "delete"];
      if (!allowed.includes(action)) throw new Error(`agent action must be one of ${allowed.join(", ")}`);
      argv.push("agent", action);
      if (action !== "run") {
        pushIf(argv, "--input", a.input);
      }
      pushIf(argv, "--id", a.id);
      const hasAgent = typeof a.agent === "string" && a.agent.trim();
      if (hasAgent) argv.push("--agent", a.agent.trim());
      // --agent and --model are mutually exclusive in `gemini-api agent run`.
      if (!hasAgent && model) argv.push("--model", model);
      pushInputs();
      pushBool(argv, "--background", a.background);
      if (action === "run" && a.stream !== true && a.background !== true && a.dry_run !== true && a.schema_only !== true) {
        argv.push("--stream=false");
      }
      pushIf(argv, "--previous-interaction-id", a.previous_interaction_id);
      pushBool(argv, "--include-input", a.include_input);
      if (typeof a.page_size === "number") argv.push("--page-size", String(Math.floor(a.page_size)));
      pushIf(argv, "--page-token", a.page_token);
      pushBool(argv, "--all", a.all);
      bodyArg(argv, a.body);
      COMMON_TAIL(argv, a);
      // For `run` the prompt input is positional; place after `--` so leading dashes cannot inject flags.
      if (action === "run" && typeof a.input === "string" && a.input.trim()) {
        pushPositional(a.input.trim());
      }
      break;
    }
    case "files": {
      const action = String(a.action || "");
      const allowed = ["upload", "list", "get", "generated-files-list", "register", "delete"];
      if (!allowed.includes(action)) throw new Error(`files action must be one of ${allowed.join(", ")}`);
      argv.push("files", action);
      const displayName = a.display_name ?? a.filename;
      pushIf(argv, "--display-name", displayName);
      pushIf(argv, "--mime-type", a.mime_type);
      pushBool(argv, "--wait", a.wait);
      if (action === "register") {
        const uris = Array.isArray(a.uris) ? a.uris.map((u) => String(u)) : typeof a.uri === "string" && a.uri.trim() ? [a.uri.trim()] : [];
        if (uris.length > 0) argv.push("--uris", JSON.stringify(uris));
      } else {
        pushIf(argv, "--uri", a.uri);
      }
      pushBool(argv, "--all", a.all);
      COMMON_TAIL(argv, a);
      // upload takes the file as a positional argument (resolved separately to a temp path).
      if (action === "upload" && typeof a.file_input === "string" && a.file_input.trim()) {
        inputsToResolve.push(a.file_input.trim());
        pushPositional(a.file_input.trim());
      }
      // get/delete take the file id positionally.
      if ((action === "get" || action === "delete") && typeof a.id === "string" && a.id.trim()) {
        pushPositional(a.id.trim());
      }
      break;
    }
    case "models": {
      const action = String(a.action || "catalog");
      const allowed = ["catalog", "list", "get"];
      if (!allowed.includes(action)) throw new Error(`models action must be one of ${allowed.join(", ")}`);
      // The offline catalog is bare `models` with no subcommand.
      if (action === "catalog") argv.push("models");
      else argv.push("models", action);
      pushBool(argv, "--all", a.all);
      if (action === "get" && typeof a.model === "string" && a.model.trim()) pushPositional(a.model.trim());
      break;
    }
    case "voices": {
      const action = String(a.action || "list");
      const allowed = ["create", "list", "get", "delete"];
      if (!allowed.includes(action)) throw new Error(`voices action must be one of ${allowed.join(", ")}`);
      argv.push("voices", action);
      pushIf(argv, "--id", a.id);
      pushBool(argv, "--all", a.all);
      bodyArg(argv, a.body);
      COMMON_TAIL(argv, a);
      break;
    }
    case "manage": {
      const resource = String(a.resource || "");
      const allowed = ["environments", "triggers", "usage", "whoami"];
      if (!allowed.includes(resource)) throw new Error(`manage resource must be one of ${allowed.join(", ")}`);
      // `usage` is a top-level flag on the CLI, not a subcommand.
      if (resource === "usage") {
        argv.push("--usage");
        break;
      }
      const sub = Array.isArray(a.subcommand)
        ? a.subcommand.map((x) => String(x).trim()).filter(Boolean)
        : a.subcommand
          ? [String(a.subcommand).trim()].filter(Boolean)
          : [];
      const allowedSubs = MANAGE_SUBCOMMANDS[resource] ?? [];
      if (sub.length > 1) {
        throw new Error(`manage accepts at most one subcommand for ${resource}`);
      }
      argv.push(resource);
      for (const s of sub) {
        if (!allowedSubs.includes(s)) {
          throw new Error(`manage subcommand not allowed for ${resource}: ${s.slice(0, 40)}`);
        }
        argv.push(s);
      }
      if (a.flags && typeof a.flags === "object" && !Array.isArray(a.flags)) {
        for (const [k, v] of Object.entries(a.flags as Record<string, unknown>)) {
          if (!/^(?:--)?[a-z][a-z0-9-]*$/i.test(k)) throw new Error(`invalid flag name: ${k}`);
          const flag = k.startsWith("--") ? k.toLowerCase() : `--${k.replace(/^-+/, "").toLowerCase()}`;
          if (!MANAGE_ALLOWED_FLAGS.has(flag)) {
            throw new Error(`manage flag not allowed: ${flag}`);
          }
          if (v === true) argv.push(flag);
          else if (v === false || v === undefined || v === null) continue;
          else if (Array.isArray(v)) {
            for (const item of v) {
              const sv = String(item);
              if (sv.startsWith("@")) throw new Error(`flag value cannot reference a file path: ${flag}`);
              argv.push(flag, sv);
            }
          } else {
            const sv = String(v);
            if (sv.startsWith("@")) throw new Error(`flag value cannot reference a file path: ${flag}`);
            argv.push(flag, sv);
          }
        }
      }
      bodyArg(argv, a.body);
      COMMON_TAIL(argv, a);
      break;
    }
    default:
      throw new Error(`unknown gemini-api tool: ${tool}`);
  }
  return { argv, inputsToResolve };
}

// ---- Executor ----------------------------------------------------------------

interface ExecResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

function runCli(
  bin: string,
  argv: string[],
  apiKey: string,
  timeoutMs: number,
  stdinText?: string,
  cwd?: string,
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, insertFlagsBeforeDoubleDash(argv, ["--no-keyring", "--no-interactive"]), {
      env: { ...process.env, GEMINI_API_KEY: apiKey },
      stdio: [stdinText ? "pipe" : "ignore", "pipe", "pipe"],
      cwd,
    });
    let stdout = "";
    let stderr = "";
    proc.stdout?.setEncoding("utf8");
    proc.stdout?.on("data", (c: string) => {
      stdout += c;
      if (stdout.length > 4 * 1024 * 1024) {
        try {
          proc.kill();
        } catch {}
      }
    });
    proc.stderr?.setEncoding("utf8");
    proc.stderr?.on("data", (c: string) => {
      stderr += c;
      if (stderr.length > 1024 * 1024) stderr = stderr.slice(-1024 * 1024);
    });
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {}
      reject(new Error(`gemini-api timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code });
    });
    if (stdinText && proc.stdin) {
      proc.stdin.write(stdinText);
      proc.stdin.end();
    }
  });
}

async function executeGeminiCli(
  tool: string,
  args: Record<string, unknown>,
  dataDir: string,
): Promise<{ content: McpContent[] }> {
  const cfg = loadSettings(dataDir);
  const bin = geminiApiBinaryPath(dataDir);
  if (!bin) throw new Error("gemini-api binary not installed (use Control Panel install)");
  const keys = resolveGeminiKeys(cfg.geminiApi.apiKeys);
  // Keyless offline/preview commands run fine without any configured key.
  const keylessOk =
    args.dry_run === true ||
    args.schema_only === true ||
    (tool === "models" && (args.action === "catalog" || !args.action)) ||
    (tool === "manage" && (args.resource === "usage" || args.resource === "whoami"));
  if (keys.length === 0 && !keylessOk) throw new Error("no Gemini API keys configured");
  const timeoutMs = cfg.geminiApi.timeoutMs;

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-gemini-api-"));
  const outDir = path.join(tempDir, "out");
  fs.mkdirSync(outDir, { recursive: true });
  try {
    // Resolve remote inputs to local temp files before constructing final argv.
    const resolvedInputs = await resolveCliInputs(args.inputs, tempDir);
    let fileInputResolved: string | null = null;
    if (tool === "files" && typeof args.file_input === "string" && args.file_input.trim()) {
      fileInputResolved = await resolveCliInput(args.file_input.trim(), tempDir);
    }
    let maskInputResolved: string | null = null;
    if (tool === "image" && typeof args.mask === "string" && args.mask.trim()) {
      maskInputResolved = await resolveCliInput(args.mask.trim(), tempDir);
    }

    const { argv } = buildCliArgs(tool, args, cfg.geminiApi.defaultModel);
    // Swap raw inputs for resolved temp paths.
    const finalArgv: string[] = [];
    const rawInputs: string[] = Array.isArray(args.inputs) ? args.inputs.map((x) => String(x)) : [];
    const inputMap = new Map<string, string>();
    rawInputs.forEach((raw, i) => {
      if (resolvedInputs[i]) inputMap.set(raw, resolvedInputs[i]);
    });
    if (fileInputResolved && typeof args.file_input === "string") {
      inputMap.set(args.file_input.trim(), fileInputResolved);
    }
    if (maskInputResolved && typeof args.mask === "string") {
      inputMap.set(args.mask.trim(), maskInputResolved);
    }
    for (let i = 0; i < argv.length; i++) {
      if ((argv[i] === "-i" || argv[i] === "--mask") && i + 1 < argv.length) {
        const raw = argv[i + 1];
        finalArgv.push(argv[i], inputMap.get(raw) || raw);
        i++;
      } else if (inputMap.has(argv[i])) {
        // Positional media inputs (e.g. `files upload <path>`) also get swapped
        // for their resolved temp paths.
        finalArgv.push(inputMap.get(argv[i])!);
      } else {
        finalArgv.push(argv[i]);
      }
    }

    const isMediaTool = tool === "image" || tool === "tts" || tool === "music" || tool === "video";
    // transcribe writes the transcript to a file and prints only its path.
    const writesOutFiles = isMediaTool || tool === "transcribe";
    let execArgv = finalArgv;
    if (writesOutFiles && args.dry_run !== true && args.schema_only !== true) {
      const extra = ["--out", outDir];
      if (tool === "image") extra.push("--output-format", "json");
      execArgv = insertFlagsBeforeDoubleDash(finalArgv, extra);
    }

    // Key rotation: retry on 401/403/429 with the next available key.
    let lastError: Error | null = null;
    const effectiveKeys = keys.length > 0 ? keys : [""];
    const maxAttempts = Math.min(effectiveKeys.length, 4);
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const key = keys.length > 0 ? pickGeminiKey(keys) : "";
      if (key === null) break;
      let result: ExecResult;
      try {
        result = await runCli(
          bin,
          execArgv,
          key,
          timeoutMs,
          typeof args.stdin_text === "string" ? args.stdin_text : undefined,
          tempDir,
        );
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        break;
      }
      const errText = scrubSecrets(`${result.stderr}\n${result.stdout}`.slice(0, 2000));
      const authFailure = result.code !== 0 && /\b(401|403|429)\b/.test(errText);
      if (authFailure) {
        if (key) restGeminiKey(key);
        lastError = new Error(`gemini-api key rejected (rotating): ${errText.slice(0, 200)}`);
        continue;
      }
      if (result.code !== 0) {
        throw new Error(`gemini-api exited ${result.code}: ${errText.slice(0, 600)}`);
      }
      return await buildCliResultContent(tool, result, outDir, dataDir);
    }
    throw lastError || new Error("all Gemini API keys are resting after auth failures");
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  }
}

const MIME_TEXT_BY_EXT: Record<string, string> = {
  md: "text/markdown",
  txt: "text/plain",
  text: "text/plain",
  json: "application/json",
  srt: "text/plain",
};

function mimeForExt(ext: string): string {
  const map: Record<string, string> = {
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", svg: "image/svg+xml",
    wav: "audio/wav", mp3: "audio/mpeg", ogg: "audio/ogg", mp4: "video/mp4",
  };
  return map[ext] || "application/octet-stream";
}

async function buildCliResultContent(
  tool: string,
  result: ExecResult,
  outDir: string,
  dataDir: string,
): Promise<{ content: McpContent[] }> {
  const content: McpContent[] = [];
  const isMediaTool = tool === "image" || tool === "tts" || tool === "music" || tool === "video";
  const stdout = result.stdout.trim();
  const stderr = result.stderr.trim();
  const textOut = stdout || stderr;

  if (tool === "transcribe") {
    // The CLI prints only the transcript file path; read the real content back.
    let transcriptText = "";
    const stored: Array<Record<string, unknown>> = [];
    try {
      for (const f of fs.readdirSync(outDir).filter((f) => !f.startsWith("."))) {
        const p = path.join(outDir, f);
        if (!fs.statSync(p).isFile()) continue;
        const ext = path.extname(f).slice(1).toLowerCase();
        const text = fs.readFileSync(p, "utf8");
        if (!transcriptText) transcriptText = text;
        const rec = storeFile(p, MIME_TEXT_BY_EXT[ext] || "text/plain", dataDir);
        stored.push({ file: f, url: rec.url, bytes: rec.bytes });
      }
    } catch {}
    content.push({
      type: "text",
      text: transcriptText || stdout || "(no output)",
    });
    if (stored.length > 0) {
      content.push({ type: "text", text: JSON.stringify({ tool, files: stored }, null, 2) });
    }
    return { content };
  }

  if (isMediaTool) {
    let produced: string[] = [];
    try {
      produced = fs.readdirSync(outDir)
        .filter((f) => !f.startsWith("."))
        .map((f) => path.join(outDir, f))
        .filter((p) => fs.statSync(p).isFile());
    } catch {}
    const stored: Array<Record<string, unknown>> = [];
    for (const file of produced) {
      const ext = path.extname(file).slice(1).toLowerCase();
      const mime = mimeForExt(ext);
      const rec = storeFile(file, mime, dataDir);
      const size = fs.statSync(file).size;
      if (mime.startsWith("image/") && mime !== "image/svg+xml" && size <= INLINE_IMAGE_CAP) {
        content.push({ type: "image", data: fs.readFileSync(file).toString("base64"), mimeType: mime });
      } else if (mime.startsWith("audio/") && size <= INLINE_AUDIO_CAP) {
        content.push({ type: "audio", data: fs.readFileSync(file).toString("base64"), mimeType: mime });
      }
      stored.push({ file: path.basename(file), url: rec.url, bytes: rec.bytes, mimeType: mime });
    }
    content.push({
      type: "text",
      text: JSON.stringify({ tool, files: stored, output: textOut.slice(0, 3000) }, null, 2),
    });
    return { content };
  }

  content.push({ type: "text", text: textOut || "(no output)" });
  return { content };
}

// ---- MCP server def ------------------------------------------------------------

const INPUTS_SCHEMA = {
  type: "array",
  items: { type: "string" },
  description: "files/<id> URIs, YouTube URLs, data URIs, or public http(s) URLs",
};

const DRY_SCHEMA = {
  dry_run: { type: "boolean" },
  schema_only: { type: "boolean" },
  body: { type: ["object", "string"] },
} as const;

export function createGeminiApiServerDef(dataDir: string): McpServerDef {
  const tools = [
    "generate", "image", "tts", "music", "video", "analyze", "decide",
    "transcribe", "agent", "files", "models", "voices", "manage",
  ] as const;

  const schemas: Record<(typeof tools)[number], Record<string, unknown>> = {
    generate: {
      type: "object",
      properties: {
        prompt: { type: "string" },
        model: { type: "string" },
        inputs: INPUTS_SCHEMA,
        system: { type: "string" },
        stdin_text: { type: "string" },
        mime_type: { type: "string" },
        previous_interaction_id: { type: "string" },
        stream: { type: "boolean" },
        output_format: { type: "string", enum: ["pretty", "json", "toon"] },
        jq: { type: "string" },
        ...DRY_SCHEMA,
      },
    },
    image: {
      type: "object",
      properties: {
        prompt: { type: "string" },
        model: { type: "string" },
        inputs: INPUTS_SCHEMA,
        aspect_ratio: { type: "string" },
        background: { type: "string", enum: ["auto", "transparent", "opaque"] },
        image_size: { type: "string", description: "1K, 2K, 4K, 8K, 512, or WxH pixels (e.g. 1800x1350)" },
        input_resolution: { type: "string", enum: ["low", "medium", "high", "ultra_high"] },
        mask: { type: "string", description: "Lossless PNG mask (files/<id>, data URI, or public http(s) URL)" },
        output_mime_type: { type: "string" },
        mime_type: { type: "string" },
        previous_interaction_id: { type: "string" },
        raw_response: { type: "boolean" },
        search: { type: "string", description: "Ground with Google Search: web, image, or web,image" },
        stdin_text: { type: "string" },
        task: { type: "string", enum: ["upscale", "svg_layering"] },
        thinking_level: { type: "string", enum: ["minimal", "medium", "high"] },
        ...DRY_SCHEMA,
      },
    },
    tts: {
      type: "object",
      properties: {
        text: { type: "string" },
        voice: { type: "string" },
        voice_prompt: { type: "string" },
        style: { type: "string" },
        multi_speaker: { type: "string" },
        model: { type: "string" },
        ...DRY_SCHEMA,
      },
    },
    music: {
      type: "object",
      properties: { prompt: { type: "string" }, model: { type: "string" }, ...DRY_SCHEMA },
    },
    video: {
      type: "object",
      properties: {
        prompt: { type: "string" },
        model: { type: "string" },
        inputs: INPUTS_SCHEMA,
        async: { type: "boolean" },
        aspect_ratio: { type: "string" },
        resolution: { type: "string" },
        resume: { type: "string" },
        poll_interval: { type: ["string", "number"] },
        poll_timeout: { type: ["string", "number"] },
        mime_type: { type: "string" },
        previous_interaction_id: { type: "string" },
        raw_response: { type: "boolean" },
        ...DRY_SCHEMA,
      },
    },
    analyze: {
      type: "object",
      properties: {
        question: { type: "string" },
        inputs: INPUTS_SCHEMA,
        mime_type: { type: "string" },
        model: { type: "string" },
        system: { type: "string" },
        stdin_text: { type: "string" },
        output_format: { type: "string", enum: ["pretty", "json", "toon"] },
        ...DRY_SCHEMA,
      },
    },
    decide: {
      type: "object",
      properties: {
        question: { type: "string", description: "Yes/no question evaluated as questions.q (or omit and pass choices/scores in body)" },
        inputs: INPUTS_SCHEMA,
        mime_type: { type: "string" },
        model: { type: "string" },
        stdin_text: { type: "string" },
        output_format: { type: "string", enum: ["pretty", "json", "toon"] },
        jq: { type: "string" },
        ...DRY_SCHEMA,
      },
    },
    transcribe: {
      type: "object",
      properties: {
        inputs: INPUTS_SCHEMA,
        format: { type: "string", enum: ["md", "text", "json", "srt"] },
        model: { type: "string" },
        no_speakers: { type: "boolean" },
        no_timestamps: { type: "boolean" },
        mime_type: { type: "string" },
        ...DRY_SCHEMA,
      },
    },
    agent: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["run", "status", "cancel", "delete-interaction", "create", "list", "get", "delete"] },
        input: { type: "string" },
        id: { type: "string" },
        agent: { type: "string" },
        model: { type: "string" },
        inputs: INPUTS_SCHEMA,
        background: { type: "boolean" },
        previous_interaction_id: { type: "string" },
        include_input: { type: "boolean" },
        stream: { type: "boolean" },
        page_size: { type: "number" },
        page_token: { type: "string" },
        all: { type: "boolean" },
        ...DRY_SCHEMA,
      },
    },
    files: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["upload", "list", "get", "generated-files-list", "register", "delete"] },
        file_input: { type: "string", description: "data URI or public http(s) URL for upload" },
        filename: { type: "string" },
        display_name: { type: "string" },
        uris: { type: "array", items: { type: "string" } },
        mime_type: { type: "string" },
        wait: { type: "boolean" },
        id: { type: "string" },
        uri: { type: "string" },
        all: { type: "boolean" },
        ...DRY_SCHEMA,
      },
    },
    models: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["catalog", "list", "get"] },
        model: { type: "string" },
        all: { type: "boolean" },
      },
    },
    voices: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["create", "list", "get", "delete"] },
        id: { type: "string" },
        all: { type: "boolean" },
        ...DRY_SCHEMA,
      },
    },
    manage: {
      type: "object",
      properties: {
        resource: { type: "string", enum: ["environments", "triggers", "usage", "whoami"] },
        subcommand: { type: ["string", "array"], items: { type: "string" } },
        flags: { type: "object" },
        ...DRY_SCHEMA,
      },
    },
  };

  const handlers: Record<string, (args: Record<string, unknown>) => Promise<{ content: McpContent[] }>> = {};
  for (const tool of tools) {
    handlers[tool] = (args) => executeGeminiCli(tool, args, dataDir);
  }

  return {
    serverName: "gemini-api",
    tools: tools.map((name) => ({
      name,
      description: `gemini-api CLI '${name}' command (official google-gemini/gemini-api-cli ${GEMINI_API_VERSION}).`,
      inputSchema: schemas[name],
    })),
    handlers,
    backendForTool() {
      return "gemini-api";
    },
  };
}

export function getGeminiApiStatus(dataDir: string): {
  binaryInstalled: boolean;
  binaryPath: string | null;
  version: string | null;
  targetVersion: string;
  keyCount: number;
} {
  const bin = geminiApiBinaryPath(dataDir);
  let version: string | null = null;
  if (bin) {
    try {
      const out = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 8000 });
      const m = `${out.stdout}${out.stderr}`.match(/(v?\d+\.\d+\.\d+)/);
      version = m ? m[1] : null;
    } catch {}
  }
  const cfg = loadSettings(dataDir);
  return {
    binaryInstalled: Boolean(bin),
    binaryPath: bin,
    version,
    targetVersion: GEMINI_API_VERSION,
    keyCount: resolveGeminiKeys(cfg.geminiApi.apiKeys).length,
  };
}
