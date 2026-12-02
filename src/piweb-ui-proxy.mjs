// Pi Web 会话归档/额度 UI 透明代理。
// 只改写 HTML、会话目录和显式归档接口；/api/agent 与其它业务请求字节流透传。
// 本进程不读取 prompt、不保存执行意图、不判断任务完成，也不注入任何消息。
import { readDeepAIUsage } from "./deepai-usage.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { isManagedSessionPath } from '../assets/piweb-overlay/portable-project-store.mjs';
import { indexedSessionPath } from '../assets/piweb-overlay/project-routing.mjs';
import { planArchive } from '../assets/piweb-overlay/redesign/files/lib/portable-auto-archive.mjs';
import { excludedTestIds, readTestIds } from "./extensions/pi-project-router/test-session-policy.mjs";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { appendLineRotating } from "./log-rotate.mjs";
import { AccountLogin } from "./account-login.mjs";
import { SessionReadOffload, matchSessionRead } from "./piweb-session-read-cache.mjs";

export const PIWEB_UI_PROXY_VERSION = "piweb-ui-proxy-v2";
export const PIWEB_ARCHIVE_VERSION = "piweb-session-archive-v9";
// Legacy, unversioned script URL. Pages get /__pi_archive_ui.<sha>.js (immutable) instead.
export const PIWEB_ARCHIVE_UI_PATH = "/__pi_archive_ui.js";
export const PIWEB_ARCHIVE_UI_PATH_RE = /^\/__pi_archive_ui(?:\.([0-9a-f]{6,40}))?\.js$/u;
export const PIWEB_UI_EVENT_PATH = "/__pi_ui_event";
export const PIWEB_ACCOUNT_USAGE_PATH = "/__pi_account_usage";
export const PIWEB_ACCOUNT_SELECT_PATH = "/__pi_account_select";
export const PIWEB_ACCOUNT_LOGIN_PATH = "/__pi_account_login";
export const PIWEB_ACCOUNT_AUTO_RESET_PATH = "/__pi_account_auto_reset";
export const PIWEB_ARCHIVE_OLDER_PATH = "/__pi_archive_older";
const ARCHIVE_OLDER_MAX_DAYS = 3650;
const PIWEB_ARCHIVE_UI_FILE = fileURLToPath(new URL("./piweb-archive-ui.js", import.meta.url));
const PIWEB_PAGE_CHUNK_REF_RE = /static\/chunks\/app\/(page-[a-z0-9]+\.js)/gu;
// Loopback JSON/HTML below this size is sent as is (compressing costs more than it saves);
// remote clients (phone bridge, tunnels) and anything larger get gzip/br.
const COMPRESS_MIN_BYTES = 32 * 1024;
// A page waits at most this long for the bridge; a slower read keeps running in the background
// (hard limit below) and lands in the snapshot for the next poll instead of being thrown away.
const ACCOUNT_USAGE_TIMEOUT_MS = 2_500;
const ACCOUNT_USAGE_COLD_WAIT_MS = 3_500; // nothing to fall back to yet: wait a little longer (page gives up at 4 s)
const ACCOUNT_USAGE_HARD_TIMEOUT_MS = 15_000;
const ACCOUNT_USAGE_REUSE_MS = 10_000;
const SESSION_LIST_PERSIST_DELAY_MS = 5_000;
const gzipAsync = promisify(zlib.gzip);
const brotliAsync = promisify(zlib.brotliCompress);

const iso = (value = Date.now()) => new Date(value).toISOString();
const normalizeError = (value) => String(value || "unknown").replace(/\s+/gu, " ").slice(0, 500);
const timeoutSignal = (ms) => AbortSignal.timeout(Math.max(1, ms));
const sha1 = (buffer) => crypto.createHash("sha1").update(buffer).digest("hex");

function pathKey(value) {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isLoopback(address) {
  const value = String(address || "");
  return value === "127.0.0.1" || value === "::1" || value === "::ffff:127.0.0.1" || value.startsWith("127.");
}

function appendVary(current, value) {
  const items = String(current || "").split(",").map((item) => item.trim()).filter(Boolean);
  if (!items.some((item) => item.toLowerCase() === value.toLowerCase())) items.push(value);
  return items.join(", ");
}

// Encoded variants are cached next to the bytes they encode (one compression per content).
function encodeCached(body, encoding, cache) {
  const cached = cache?.get(encoding);
  if (cached) return cached;
  const work = encoding === "br"
    ? brotliAsync(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: body.length } })
    : gzipAsync(body, { level: 6 });
  if (cache) {
    cache.set(encoding, work);
    work.catch(() => cache.delete(encoding));
  }
  return work;
}

function isPathInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return Boolean(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function boundedSessionHeader(filePath) {
  const descriptor = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.alloc(64 * 1024);
    const read = fs.readSync(descriptor, buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, read).toString("utf8");
    const end = text.indexOf("\n");
    if (end < 0) throw new Error("Pi session header exceeds 64 KiB or has no line boundary");
    return JSON.parse(text.slice(0, end).replace(/\r$/u, ""));
  } finally {
    fs.closeSync(descriptor);
  }
}

export class SessionArchiveStore {
  constructor(filePath, options = {}) {
    this.filePath = path.resolve(filePath);
    this.sessionRoot = path.resolve(options.sessionRoot || path.join(path.dirname(this.filePath), "sessions"));
    this.now = options.now || Date.now;
    // The proxy is the only writer (write-through below); an outside edit is noticed within this window.
    this.recheckMs = Number.isFinite(options.recheckMs) ? options.recheckMs : 2_000;
    this.cache = null;
    this.sessionPathKeys = new Map();
  }

  fresh() {
    return { version: 1, archiveVersion: PIWEB_ARCHIVE_VERSION, updatedAt: iso(this.now()), sessions: {} };
  }

  // Full read for mutations: callers modify the returned object before save(), so never share the cache.
  load() {
    if (!fs.existsSync(this.filePath)) return this.fresh();
    let value;
    try { value = JSON.parse(fs.readFileSync(this.filePath, "utf8")); }
    catch (error) { throw new Error(`session archive index is unreadable: ${String(error?.message || error)}`); }
    if (value?.version !== 1 || !value.sessions || typeof value.sessions !== "object" || Array.isArray(value.sessions)) {
      throw new Error("unsupported session archive index schema");
    }
    return value;
  }

  stamp() {
    try {
      const stat = fs.statSync(this.filePath);
      return `${stat.mtimeMs}:${stat.size}`;
    } catch (error) {
      if (error?.code === "ENOENT") return "missing";
      throw error;
    }
  }

  index(value, stamp) {
    const keys = new Map();
    for (const [id, record] of Object.entries(value.sessions)) {
      if (record?.relativePath) keys.set(id, this.recordKey(record));
    }
    return { stamp, value, keys, checkedAt: Date.now() };
  }

  // Parsed index plus Map<id, normalized absolute path>; the returned object stays identical
  // until the file changes, so callers can use it as a cache key.
  cached() {
    const now = Date.now();
    if (this.cache && now - this.cache.checkedAt < this.recheckMs) return this.cache;
    const stamp = this.stamp();
    if (this.cache?.stamp === stamp) {
      this.cache.checkedAt = now;
      return this.cache;
    }
    this.cache = this.index(this.load(), stamp);
    return this.cache;
  }

  save(state) {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const value = { ...state, version: 1, archiveVersion: PIWEB_ARCHIVE_VERSION, updatedAt: iso(this.now()) };
    const temporary = `${this.filePath}.tmp-${process.pid}-${crypto.randomUUID()}`;
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", { flag: "wx" });
    try { fs.renameSync(temporary, this.filePath); }
    finally { try { if (fs.existsSync(temporary)) fs.rmSync(temporary, { force: true }); } catch {} }
    this.cache = this.index(value, this.stamp());
  }

  recordKey(record) {
    return pathKey(path.resolve(this.sessionRoot, ...String(record.relativePath).split("/")));
  }

  sessionKey(filePath) {
    let key = this.sessionPathKeys.get(filePath);
    if (key === undefined) {
      if (this.sessionPathKeys.size > 50_000) this.sessionPathKeys.clear();
      key = pathKey(filePath);
      this.sessionPathKeys.set(filePath, key);
    }
    return key;
  }

  validateSession(info) {
    const id = String(info?.id || "").trim();
    let filePath = path.resolve(String(info?.path || ""));
    if (!id || !info?.path) throw new Error("archive requires a persisted Pi session id and path");
    if (path.extname(filePath).toLowerCase() !== ".jsonl") throw new Error("archive target is not a Pi JSONL session");
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) throw new Error("archive target Pi session does not exist");
    const realRoot = fs.realpathSync(this.sessionRoot);
    const realFile = fs.realpathSync(filePath);
    if (!isManagedSessionPath(filePath, this.sessionRoot)) throw new Error("archive target is outside the configured Pi sessions root");
    filePath = indexedSessionPath(path.dirname(this.sessionRoot), filePath);
    const header = boundedSessionHeader(realFile);
    if (header?.type !== "session" || String(header.id || "") !== id) {
      throw new Error("archive target header does not match the requested Pi session id");
    }
    const stat = fs.statSync(realFile);
    return {
      id,
      filePath,
      relativePath: path.relative(this.sessionRoot, filePath).split(path.sep).join("/"),
      cwd: String(info.cwd || ""),
      name: String(info.name || ""),
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    };
  }

  recordMatches(record, filePath) {
    if (!record?.relativePath || !filePath) return false;
    return this.recordKey(record) === pathKey(filePath);
  }

  archiveMany(infos, groupId = "") {
    const validated = [...new Map((infos || []).map((info) => {
      const item = this.validateSession(info);
      return [item.id, item];
    })).values()];
    if (!validated.length) throw new Error("archive requires at least one persisted Pi session");
    const archiveGroupId = String(groupId || validated[0].id);
    const state = this.load();
    const archivedAt = iso(this.now());
    let createdCount = 0;
    const records = [];
    for (const item of validated) {
      const existing = state.sessions[item.id];
      if (existing && (!this.recordMatches(existing, item.filePath) || String(existing.groupId || existing.id) !== archiveGroupId)) {
        throw new Error(`session ${item.id} already belongs to a different archive record`);
      }
      const record = existing || {
        id: item.id,
        groupId: archiveGroupId,
        relativePath: item.relativePath,
        archivedAt,
        cwd: item.cwd,
        name: item.name,
        size: item.size,
        mtimeMs: item.mtimeMs,
      };
      if (!existing) createdCount += 1;
      state.sessions[item.id] = record;
      records.push(record);
    }
    if (createdCount) this.save(state);
    return { created: createdCount > 0, createdCount, records };
  }

  restore(id) {
    const sessionId = String(id || "");
    const state = this.load();
    const record = state.sessions[sessionId];
    if (!record) return { restored: false, sessionIds: [] };
    const groupId = String(record.groupId || record.id);
    const sessionIds = Object.values(state.sessions)
      .filter((item) => String(item.groupId || item.id) === groupId)
      .map((item) => String(item.id));
    for (const archivedId of sessionIds) delete state.sessions[archivedId];
    this.save(state);
    return { restored: true, groupId, sessionIds };
  }

  // Hot path (every session list): id lookup in the cached index, then one string comparison
  // against the session path's memoized key. No file read, no per-request path.resolve.
  partition(sessions) {
    const { value, keys } = this.cached();
    const active = [];
    const archived = [];
    for (const session of Array.isArray(sessions) ? sessions : []) {
      const id = String(session?.id || "");
      const key = keys.get(id);
      const record = key === undefined ? null : value.sessions[id];
      if (record && session?.path && key === this.sessionKey(String(session.path))) {
        archived.push({
          ...session,
          archived: true,
          archivedAt: String(record.archivedAt || ""),
          archiveGroupId: String(record.groupId || record.id || ""),
        });
      } else active.push(session);
    }
    return { active, archived };
  }
}

export function resolvePiWebPageChunk(packageRoot) {
  if (!packageRoot) return null;
  const manifestFile = path.join(packageRoot, ".next", "server", "app", "page_client-reference-manifest.js");
  const manifest = fs.readFileSync(manifestFile, "utf8");
  const names = [...new Set([...manifest.matchAll(PIWEB_PAGE_CHUNK_REF_RE)].map((match) => match[1]))];
  if (names.length !== 1) throw new Error(`pi-web page chunk manifest references ${names.length} assets (expected 1)`);
  const name = names[0];
  const file = path.join(packageRoot, ".next", "static", "chunks", "app", name);
  if (!fs.existsSync(file)) throw new Error(`pi-web page chunk missing: ${file}`);
  return { name, file, manifestFile };
}

export function rewritePiWebPageChunkReferences(html, currentAsset) {
  if (!currentAsset?.name) return { html: String(html), replacements: 0, staleNames: [] };
  let replacements = 0;
  const staleNames = new Set();
  const out = String(html).replace(PIWEB_PAGE_CHUNK_REF_RE, (reference, name) => {
    if (name === currentAsset.name) return reference;
    replacements += 1;
    staleNames.add(name);
    return `static/chunks/app/${currentAsset.name}`;
  });
  return { html: out, replacements, staleNames: [...staleNames] };
}

export class PiWebUiProxy {
  constructor(options = {}) {
    const dataRoot = path.resolve(options.dataRoot || process.env.PI_PORTABLE_DATA || path.join(process.cwd(), "data"));
    this.dataRoot = dataRoot;
    this.sessionRoot = path.resolve(options.sessionRoot || path.join(dataRoot, ".pi", "agent", "sessions"));
    this.webPort = Number(options.webPort || process.env.PI_WEB_PORT || 30140);
    this.publicWebPort = Number(options.publicWebPort || process.env.PI_RUN_SUPERVISOR_PUBLIC_PORT || 0);
    this.healthPort = Number(options.healthPort || process.env.PI_RUN_SUPERVISOR_PORT || (this.publicWebPort || this.webPort) + 1);
    this.bridgePort = Number(options.bridgePort || process.env.CODEX_PROXY_PORT || 8794);
    this.fetch = options.fetchImpl || globalThis.fetch;
    this.webRequest = options.webRequest || ((options, callback) => http.request(options, callback));
    this.now = options.now || Date.now;
    this.archiveStore = options.archiveStore || new SessionArchiveStore(
      options.archiveFile || path.join(path.dirname(this.sessionRoot), "session-archive.json"),
      { sessionRoot: this.sessionRoot, now: this.now },
    );
    // Injected script: one in-memory copy per content hash, served under /__pi_archive_ui.<sha>.js with
    // immutable caching and pre-compressed variants. The file is re-checked (async stat) at most once a
    // second on page loads, so editing it still takes effect without a restart.
    this.archiveUiFixed = typeof options.archiveUiSource === "string";
    this.archiveUiVersions = new Map();
    this.archiveUiCheckedAt = 0;
    this.archiveUiRefreshing = null;
    this.archiveUiFailure = "";
    this.archiveUiStamp = "";
    if (!this.archiveUiFixed) {
      try { const stat = fs.statSync(PIWEB_ARCHIVE_UI_FILE); this.archiveUiStamp = `${stat.mtimeMs}:${stat.size}`; } catch {}
    }
    this.archiveUiSource = this.archiveUiFixed ? options.archiveUiSource : fs.readFileSync(PIWEB_ARCHIVE_UI_FILE, "utf8");
    this.setArchiveUi(this.archiveUiSource);
    this.sessionCatalogue = [];
    this.sessionCatalogueAt = 0;
    this.runningIds = new Set();
    this.sessionListCacheFile = path.resolve(options.sessionListCacheFile || path.join(dataRoot, "piweb-session-list-cache.json"));
    this.agentDir = path.dirname(this.sessionRoot);
    this.testSessionPolicyCache = null;
    this.bootstrapSessionList = null;
    this.bootstrapSessionListChecked = false;
    this.bootstrapSessionListServed = false;
    this.sessionListRefreshPromise = null;
    // Last parsed upstream list per request kind; identical bytes + unchanged archive index reuse it.
    this.sessionListMemo = { full: null, summary: null };
    this.sessionListPersistDelayMs = Number.isFinite(options.sessionListPersistDelayMs) ? options.sessionListPersistDelayMs : SESSION_LIST_PERSIST_DELAY_MS;
    this.sessionListPersistTimer = null;
    this.sessionListPersistPending = null;
    this.sessionListPersistRunning = null;
    this.sessionListPersistedRaw = null;
    this.accountAutoResetDesktopOrigin = options.accountAutoResetDesktopOrigin;
    this.accountUsageTimeoutMs = Number.isFinite(options.accountUsageTimeoutMs) ? options.accountUsageTimeoutMs : ACCOUNT_USAGE_TIMEOUT_MS;
    this.accountUsageReuseMs = Number.isFinite(options.accountUsageReuseMs) ? options.accountUsageReuseMs : ACCOUNT_USAGE_REUSE_MS;
    this.accountUsage = { data: null, fetchedAt: 0, state: "", failures: 0, failingSince: 0, lastFailureLogAt: 0, lastSlowLogAt: 0, slowAnswers: 0, inflight: { force: null, normal: null } };
    this.preferenceCache = null;
    this.uiEvents = new Map();
    this.logFile = path.resolve(options.logFile || path.join(dataRoot, "piweb-ui-proxy.log"));
    const portableHome = String(process.env.PI_PORTABLE_HOME || "").trim();
    const configuredRoot = options.piWebPackageRoot || (portableHome ? path.join(portableHome, "app", "node_modules", "@agegr", "pi-web") : "");
    this.piWebPackageRoot = configuredRoot ? path.resolve(configuredRoot) : "";
    this.pageChunkAsset = null;
    this.pageChunkManifestStamp = "";
    this.pageChunkFailure = "";
    this.pageChunkCheckedAt = 0;
    this.pageChunkResult = null;
    this.pageChunkBody = null;
    this.pageChunkRewriteKeys = new Set();
    this.pageChunkServedNames = new Set();
    this.server = null;
    this.proxyServer = null;
    this.closed = false;
    // 会话详情读取分流：空闲会话的 GET /api/sessions/<id>(/context) 在只读子进程里算并按文件指纹缓存，
    // pi-web 主进程不再被大会话的同步解析冻结（实测 242 MB 会话把所有请求卡住 4–25 s）。
    this.sessionReads = options.sessionReadOffload === false ? null : new SessionReadOffload({
      dataRoot,
      sessionRoot: this.sessionRoot,
      packageRoot: options.sessionReaderPackageRoot ?? this.piWebPackageRoot,
      readerScript: options.sessionReaderScript,
      env: {
        ...process.env,
        PI_PORTABLE_DATA: dataRoot,
        PI_CODING_AGENT_DIR: path.dirname(this.sessionRoot), // = DATA/.pi/agent，与 pi-web 相同
        HOME: dataRoot, USERPROFILE: dataRoot, // 与 launcher 给 pi-web 的环境一致
        NODE_ENV: "production",
      },
      log: (event, detail) => this.log(event, detail),
    });
    this.readRunning = { ids: new Set(), at: 0, probe: null };
    this.sessionReadWarmAt = 0;
    this.accountLogin = options.accountLogin || new AccountLogin({
      dataRoot,
      log: (event, detail) => this.log(event, detail),
      context: async () => {
        const result = await this.fetch(`http://127.0.0.1:${this.bridgePort}/health`, { signal: timeoutSignal(1500) });
        const health = await result.json();
        if (!result.ok || !health.accountHomes) throw new Error("账号池未启用，无法登录");
        const candidate = process.env.CODEX_PRIMARY_AUTH_FILE || path.resolve(health.accountHomes, "..", "..", "..", "homes", "primary", "auth.json");
        return { homesRoot: health.accountHomes, primaryAuthFile: fs.existsSync(candidate) ? candidate : undefined };
      },
    });
  }

  log(event, detail = {}) {
    const row = { ts: iso(this.now()), version: PIWEB_UI_PROXY_VERSION, event, ...detail };
    const written = appendLineRotating(this.logFile, JSON.stringify(row));
    if (!written.ok) console.error(`[piweb-ui-proxy-log] ${written.error}`);
    return row;
  }

  proxyHeaders(headers, extra = {}) {
    // 保留浏览器原 Host，使 Pi Web 的 Origin/Host 同源校验继续成立。
    const result = { ...headers, ...extra };
    if (!result.host) result.host = `127.0.0.1:${this.webPort}`;
    delete result.connection;
    return result;
  }

  streamProxy(request, response) {
    const upstream = this.webRequest({
      hostname: "127.0.0.1",
      port: this.webPort,
      method: request.method,
      path: request.url,
      headers: this.proxyHeaders(request.headers),
    }, (upstreamResponse) => {
      response.writeHead(upstreamResponse.statusCode || 502, upstreamResponse.headers);
      upstreamResponse.pipe(response);
    });
    upstream.on("error", (error) => {
      this.log("upstream-stream-error", { path: request.url || "", reason: normalizeError(error?.message || error) });
      if (!response.headersSent) response.writeHead(502, { "content-type": "application/json" });
      if (!response.destroyed) response.end(JSON.stringify({ error: "Pi Web upstream unavailable" }));
    });
    request.on("aborted", () => upstream.destroy());
    response.on("close", () => { if (!response.writableEnded) upstream.destroy(); });
    request.pipe(upstream);
  }

  // Loopback upstream is read as identity (Next would gzip only for us to inflate it again);
  // the browser-facing response is compressed by sendBuffer. Conditional headers are dropped
  // because the body is rewritten (our own ETag answers revalidation).
  async fetchBufferedUpstream(request, rawBody = Buffer.alloc(0)) {
    const headers = this.proxyHeaders(request.headers, {
      "accept-encoding": "identity",
      "content-length": String(rawBody.length),
    });
    delete headers["if-none-match"];
    delete headers["if-modified-since"];
    return new Promise((resolve, reject) => {
      const upstream = this.webRequest({
        hostname: "127.0.0.1",
        port: this.webPort,
        method: request.method,
        path: request.url,
        headers,
      }, (upstreamResponse) => {
        const chunks = [];
        upstreamResponse.on("data", (chunk) => chunks.push(chunk));
        upstreamResponse.on("end", () => resolve({
          status: upstreamResponse.statusCode || 502,
          headers: upstreamResponse.headers,
          body: Buffer.concat(chunks),
        }));
      });
      upstream.once("error", reject);
      upstream.end(rawBody);
    });
  }

  writeBuffered(response, upstreamResult, overrides = {}) {
    const body = overrides.body ?? upstreamResult.body;
    const headers = { ...upstreamResult.headers, ...overrides.headers, "content-length": String(body.length) };
    delete headers["content-encoding"];
    delete headers["transfer-encoding"];
    if (overrides.changed) {
      delete headers.etag;
      delete headers["content-md5"];
    }
    response.writeHead(overrides.status || upstreamResult.status, headers);
    response.end(body);
  }

  jsonResponse(response, status, value, headers = {}) {
    const body = Buffer.from(JSON.stringify(value));
    response.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(body.length),
      "cache-control": "no-store",
      ...headers,
    });
    response.end(body);
  }

  pickEncoding(request, size, minBytes = COMPRESS_MIN_BYTES) {
    if (size < 1024) return "";
    const remote = !isLoopback(request.socket?.remoteAddress) || Boolean(request.headers["x-forwarded-for"]);
    if (!remote && size < minBytes) return "";
    const accept = String(request.headers["accept-encoding"] || "").toLowerCase();
    if (/(^|[\s,])br(\s*(;|,|$))/u.test(accept) && !/br\s*;\s*q=0(\.0*)?(\s*(,|$))/u.test(accept)) return "br";
    if (/(^|[\s,])gzip(\s*(;|,|$))/u.test(accept) && !/gzip\s*;\s*q=0(\.0*)?(\s*(,|$))/u.test(accept)) return "gzip";
    return "";
  }

  // Buffered responses go out compressed when it pays (see COMPRESS_MIN_BYTES); `encoded` caches
  // the compressed variants of a body that is served repeatedly.
  async sendBuffer(request, response, status, headers, body, { encoded = null, minBytes = COMPRESS_MIN_BYTES } = {}) {
    const encoding = this.pickEncoding(request, body.length, minBytes);
    const out = { ...headers, vary: appendVary(headers.vary, "Accept-Encoding") };
    delete out["content-encoding"];
    delete out["transfer-encoding"];
    let payload = body;
    if (encoding) {
      try {
        payload = await encodeCached(body, encoding, encoded);
        out["content-encoding"] = encoding;
      } catch (error) {
        this.log("response-compression-failed", { encoding, bytes: body.length, reason: normalizeError(error?.message || error) });
        payload = body;
      }
    }
    out["content-length"] = String(payload.length);
    if (response.destroyed) return;
    response.writeHead(status, out);
    response.end(payload);
  }

  mutationOriginAllowed(request) {
    const origin = String(request.headers.origin || "");
    if (!origin) return true;
    try {
      const source = new URL(origin);
      return ["http:", "https:"].includes(source.protocol)
        && source.host.toLowerCase() === String(request.headers.host || "").toLowerCase();
    } catch { return false; }
  }

  // One bridge read at a time (shared by every tab). A busy bridge answers late, not never: the
  // read is not aborted at the page's 2.5 s budget, only at the 15 s hard limit.
  refreshAccountUsage(force = false) {
    const usage = this.accountUsage;
    const kind = force ? "force" : "normal";
    if (usage.inflight[kind]) return usage.inflight[kind];
    const work = (async () => {
      const startedAt = Date.now();
      try {
        const upstream = await this.fetch(`http://127.0.0.1:${this.bridgePort}/account-usage${force ? "?refresh=1" : ""}`, {
          cache: "no-store",
          signal: timeoutSignal(ACCOUNT_USAGE_HARD_TIMEOUT_MS),
        });
        const body = await upstream.json();
        if (!upstream.ok || !body || !Array.isArray(body.accounts)) throw new Error(`bridge account usage HTTP ${upstream.status}`);
        usage.data = body;
        usage.fetchedAt = Date.now();
        if (usage.state === "error") {
          this.log("account-usage-proxy-recovered", { bridgePort: this.bridgePort, failures: usage.failures, downMs: Date.now() - usage.failingSince, elapsedMs: Date.now() - startedAt });
        }
        usage.state = "ok";
        usage.failures = 0;
        return true;
      } catch (error) {
        const reason = normalizeError(error?.message || error);
        usage.failures += 1;
        const now = Date.now();
        // Log the transition, then at most every 10 minutes while it lasts (with the running count).
        if (usage.state !== "error") {
          usage.state = "error";
          usage.failingSince = now;
          usage.lastFailureLogAt = now;
          this.log("account-usage-proxy-error", { bridgePort: this.bridgePort, reason, elapsedMs: now - startedAt, snapshotAgeMs: usage.data ? now - usage.fetchedAt : null });
        } else if (now - usage.lastFailureLogAt >= 600_000) {
          usage.lastFailureLogAt = now;
          this.log("account-usage-proxy-still-failing", { bridgePort: this.bridgePort, reason, failures: usage.failures, downMs: now - usage.failingSince, snapshotAgeMs: usage.data ? now - usage.fetchedAt : null });
        }
        return false;
      } finally {
        usage.inflight[kind] = null;
      }
    })();
    usage.inflight[kind] = work;
    return work;
  }

  async handleAccountUsageProxy(response, parsedUrl) {
    const usage = this.accountUsage;
    const force = parsedUrl.searchParams.get("refresh") === "1";
    const reusable = !force && usage.data && Date.now() - usage.fetchedAt < this.accountUsageReuseMs;
    let ok = true;
    if (!reusable) {
      const budget = usage.data ? this.accountUsageTimeoutMs : Math.max(this.accountUsageTimeoutMs, ACCOUNT_USAGE_COLD_WAIT_MS);
      let timer;
      ok = await Promise.race([
        this.refreshAccountUsage(force),
        new Promise((resolve) => { timer = setTimeout(() => resolve(null), budget); timer.unref?.(); }),
      ]);
      clearTimeout(timer);
      if (ok === null) {
        // Degraded answer (stale snapshot or 503) while the bridge is still working: logged, rate-limited.
        usage.slowAnswers += 1;
        const now = Date.now();
        if (now - usage.lastSlowLogAt >= 600_000) {
          usage.lastSlowLogAt = now;
          this.log("account-usage-proxy-slow", { bridgePort: this.bridgePort, budgetMs: budget, slowAnswers: usage.slowAnswers, snapshotAgeMs: usage.data ? now - usage.fetchedAt : null });
        }
      }
    }
    if (usage.data) {
      const ageMs = Math.max(0, Date.now() - usage.fetchedAt);
      const source = reusable ? "memory" : ok ? "bridge" : ok === null ? "stale-slow" : "stale-snapshot";
      this.jsonResponse(response, 200, { ...usage.data, proxyAgeMs: ageMs, ...(ok ? {} : { proxyStale: true }) }, { "x-pi-usage-source": source });
      return;
    }
    this.jsonResponse(response, 503, {
      ok: false,
      enabled: false,
      refreshing: false,
      modelTokensConsumed: 0,
      accounts: [],
      error: "账号额度服务暂不可用",
    });
  }

  // Browser-side fail-open/degraded paths report here so they land in this proxy's rotating log.
  async handleUiEvent(request, response) {
    if (!this.mutationOriginAllowed(request) || !/^application\/json\b/iu.test(String(request.headers["content-type"] || ""))) {
      this.jsonResponse(response, 403, { ok: false });
      return;
    }
    let input;
    try { input = await this.readControlJson(request, 2048); }
    catch { this.jsonResponse(response, 400, { ok: false }); return; }
    const event = String(input?.event || "");
    if (!/^[a-z0-9-]{1,64}$/u.test(event)) { this.jsonResponse(response, 400, { ok: false }); return; }
    const detail = JSON.stringify(input?.detail ?? {}).slice(0, 300);
    const key = `${event}:${detail}`;
    const now = Date.now();
    if (now - (this.uiEvents.get(key) || 0) >= 600_000) {
      if (this.uiEvents.size > 200) this.uiEvents.clear();
      this.uiEvents.set(key, now);
      this.log(`ui-${event}`, { detail });
    }
    response.writeHead(204, { "cache-control": "no-store" });
    response.end();
  }

  async readControlJson(request, limit = 4096) {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of request) {
      const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += value.length;
      if (bytes > limit) throw new Error(`control request exceeds ${limit} bytes`);
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }

  async handleAccountSelectProxy(request, response) {
    if (!this.mutationOriginAllowed(request)) {
      this.log("account-select-rejected", { reason: "cross-origin mutation" });
      this.jsonResponse(response, 403, { ok: false, error: "跨域账号切换已拒绝" });
      return;
    }
    if (!/^application\/json\b/iu.test(String(request.headers["content-type"] || ""))) {
      this.log("account-select-rejected", { reason: "content-type must be application/json" });
      this.jsonResponse(response, 415, { ok: false, error: "需要 Content-Type: application/json" });
      return;
    }
    let id = "";
    try { id = String((await this.readControlJson(request))?.id || ""); }
    catch (error) {
      const reason = normalizeError(error?.message || error);
      this.log("account-select-rejected", { reason });
      this.jsonResponse(response, 400, { ok: false, error: "账号切换请求无效" });
      return;
    }
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/u.test(id)) {
      this.log("account-select-rejected", { id: id.slice(0, 32), reason: "invalid account id" });
      this.jsonResponse(response, 400, { ok: false, error: "账号 id 无效" });
      return;
    }
    try {
      const upstream = await this.fetch(`http://127.0.0.1:${this.bridgePort}/account/select`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id }),
        cache: "no-store",
        signal: timeoutSignal(1000),
      });
      const body = await upstream.json().catch(() => ({}));
      if (!upstream.ok || body?.ok !== true) {
        const status = upstream.status >= 400 && upstream.status < 500 ? upstream.status : 502;
        const reason = normalizeError(body?.error || `bridge account select HTTP ${upstream.status}`);
        this.log("account-select-failed", { id, status, reason });
        this.jsonResponse(response, status, { ok: false, error: reason });
        return;
      }
      this.log("account-select-success", { id });
      this.jsonResponse(response, 200, body);
    } catch (error) {
      const reason = normalizeError(error?.message || error);
      this.log("account-select-proxy-error", { id, bridgePort: this.bridgePort, reason });
      this.jsonResponse(response, 503, { ok: false, error: "账号切换服务暂不可用" });
    }
  }

  async handleAccountAutoReset(request, response) {
    const desktopOrigin = this.accountAutoResetDesktopOrigin;
    const localOrigin = desktopOrigin
      ? request.headers.origin === desktopOrigin
      : /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/iu.test(String(request.headers.host || "")) && Boolean(request.headers.origin);
    if (!localOrigin || !this.mutationOriginAllowed(request) || request.headers["sec-fetch-site"] === "cross-site") {
      this.log("account-auto-reset-rejected", { reason: "non-local-or-cross-origin" });
      return this.jsonResponse(response, 403, { ok: false, error: "仅允许本机同源操作" });
    }
    if (!/^application\/json\b/iu.test(String(request.headers["content-type"] || ""))) {
      this.log("account-auto-reset-rejected", { reason: "non-json" });
      return this.jsonResponse(response, 415, { ok: false, error: "需要 JSON 请求" });
    }
    try {
      const input = await this.readControlJson(request);
      if (typeof input.enabled !== "boolean") throw new Error("invalid enabled");
      const upstream = await this.fetch(`http://127.0.0.1:${this.bridgePort}/account/auto-reset`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: input.enabled }), signal: timeoutSignal(3000),
      });
      const body = await upstream.json();
      if (!upstream.ok || !body.ok) throw new Error("bridge rejected setting");
      this.log("account-auto-reset-configured", { enabled: input.enabled });
      return this.jsonResponse(response, 200, body);
    } catch {
      this.log("account-auto-reset-failed", { reason: "invalid-input-or-bridge-unavailable" });
      return this.jsonResponse(response, 400, { ok: false, error: "自动额度卡设置未保存，请检查桥接服务" });
    }
  }

  async handleAccountLogin(request, response) {
    // Login controls are local-only and require browser same-origin JSON POSTs.
    // No CORS, callback URLs/session handles in query strings, or token responses.
    const host = String(request.headers.host || "");
    if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/iu.test(host)
      || !request.headers.origin || !this.mutationOriginAllowed(request)
      || request.headers["sec-fetch-site"] === "cross-site") {
      this.log("account-login-rejected", { reason: "non-local-or-cross-origin" });
      return this.jsonResponse(response, 403, { ok: false, error: "登录仅允许本机同源操作" });
    }
    if (!/^application\/json\b/iu.test(String(request.headers["content-type"] || ""))) {
      this.log("account-login-rejected", { reason: "non-json" });
      return this.jsonResponse(response, 415, { ok: false, error: "需要 JSON 请求" });
    }
    let input;
    try { input = await this.readControlJson(request, 8192); }
    catch {
      this.log("account-login-rejected", { reason: "invalid-json" });
      return this.jsonResponse(response, 400, { ok: false, error: "登录请求无效" });
    }
    try {
      let login;
      if (input.action === "remove") {
        if (this.accountLogin.busy() || this.accountLogin.starting) throw new Error("已有登录进行中，请先完成或取消");
        if (!/^[a-z0-9][a-z0-9_-]{0,31}$/u.test(input.id) || typeof input.email !== "string") throw new Error("账号删除请求无效");
        const upstream = await this.fetch(`http://127.0.0.1:${this.bridgePort}/account/remove`, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: input.id, email: input.email }), signal: timeoutSignal(2000),
        });
        const result = await upstream.json();
        if (!upstream.ok || !result.ok) throw new Error(result.error || "账号移除失败，桥接服务需更新");
        this.log("account-remove-success", { id: input.id, credentialsPreserved: true });
        return this.jsonResponse(response, 200, result);
      }
      if (input.action === "start") login = await this.accountLogin.start(input.mode, input.id);
      else if (input.action === "status") { this.accountLogin.require(input.session); login = this.accountLogin.view(); }
      else if (input.action === "cancel") login = this.accountLogin.cancel(input.session);
      else if (input.action === "complete") login = await this.accountLogin.complete(input.session, input.callback);
      else throw new Error("登录操作无效");
      this.jsonResponse(response, 200, { ok: true, login });
    } catch (error) {
      const reason = /^(登录|授权|账号|原账号|该账号|无法|凭据|回调|代理|出口|请|已有)/u.test(error?.message || "") ? error.message : "登录服务暂不可用，请重试";
      this.log("account-login-control-failed", { reason });
      this.jsonResponse(response, 400, { ok: false, error: reason });
    }
  }

  setArchiveUi(source) {
    const buffer = Buffer.from(source);
    const sha = sha1(buffer).slice(0, 12);
    const existing = this.archiveUiVersions.get(sha);
    if (existing) { this.archiveUi = existing; return existing; }
    const entry = { sha, buffer, path: `/__pi_archive_ui.${sha}.js`, encoded: new Map() };
    this.archiveUi = entry;
    this.archiveUiVersions.set(sha, entry);
    // Pages loaded before an edit keep requesting their own hash; keep a few recent versions.
    for (const old of [...this.archiveUiVersions.keys()].slice(0, Math.max(0, this.archiveUiVersions.size - 4))) this.archiveUiVersions.delete(old);
    // Pre-compress off the event loop so the first page load does not pay for it.
    for (const encoding of ["br", "gzip"]) encodeCached(buffer, encoding, entry.encoded).catch((error) => {
      this.log("piweb-archive-ui-compress-failed", { encoding, reason: normalizeError(error?.message || error) });
    });
    return entry;
  }

  refreshArchiveUi() {
    if (this.archiveUiFixed || Date.now() - this.archiveUiCheckedAt < 1_000) return this.archiveUiRefreshing;
    if (this.archiveUiRefreshing) return this.archiveUiRefreshing;
    this.archiveUiCheckedAt = Date.now();
    this.archiveUiRefreshing = (async () => {
      try {
        const stat = await fs.promises.stat(PIWEB_ARCHIVE_UI_FILE);
        const stamp = `${stat.mtimeMs}:${stat.size}`;
        if (stamp === this.archiveUiStamp) return;
        const source = await fs.promises.readFile(PIWEB_ARCHIVE_UI_FILE, "utf8");
        this.archiveUiStamp = stamp;
        this.archiveUiFailure = "";
        if (source === this.archiveUiSource) return;
        this.archiveUiSource = source;
        const entry = this.setArchiveUi(source);
        this.log("piweb-archive-ui-reloaded", { version: PIWEB_ARCHIVE_VERSION, sha: entry.sha, bytes: entry.buffer.length });
      } catch (error) {
        const reason = normalizeError(error?.message || error);
        if (reason !== this.archiveUiFailure) this.log("piweb-archive-ui-reload-failed", { reason });
        this.archiveUiFailure = reason;
      } finally {
        this.archiveUiRefreshing = null;
      }
    })();
    return this.archiveUiRefreshing;
  }

  async serveArchiveUi(request, response, parsedUrl) {
    const requested = PIWEB_ARCHIVE_UI_PATH_RE.exec(parsedUrl.pathname)?.[1] || "";
    let entry = requested ? this.archiveUiVersions.get(requested) : null;
    const immutable = Boolean(entry);
    if (!entry) {
      // Legacy URL, or a hash this process no longer holds: serve the current file, revalidated.
      if (requested) this.log("piweb-archive-ui-version-miss", { requested, current: this.archiveUi.sha });
      await this.refreshArchiveUi();
      entry = this.archiveUi;
    }
    const etag = `"${entry.sha}"`;
    const headers = {
      "content-type": "application/javascript; charset=utf-8",
      "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
      etag,
      "x-content-type-options": "nosniff",
    };
    if (!immutable && request.headers["if-none-match"] === etag) {
      response.writeHead(304, { ...headers, vary: "Accept-Encoding" });
      response.end();
      return;
    }
    await this.sendBuffer(request, response, 200, headers, entry.buffer, { encoded: entry.encoded, minBytes: 0 });
  }

  currentPiWebPageChunk() {
    if (!this.piWebPackageRoot) return null;
    // Re-validated at most every 5 s (failures included): never a stat per request.
    const now = Date.now();
    if (now - this.pageChunkCheckedAt < 5_000) return this.pageChunkResult;
    this.pageChunkCheckedAt = now;
    this.pageChunkResult = this.readPiWebPageChunk();
    return this.pageChunkResult;
  }

  readPiWebPageChunk() {
    const manifestFile = path.join(this.piWebPackageRoot, ".next", "server", "app", "page_client-reference-manifest.js");
    try {
      const stat = fs.statSync(manifestFile);
      const stamp = `${stat.mtimeMs}:${stat.size}`;
      if (this.pageChunkAsset && this.pageChunkManifestStamp === stamp) return this.pageChunkAsset;
      const previous = this.pageChunkAsset?.name || "";
      const asset = resolvePiWebPageChunk(this.piWebPackageRoot);
      this.pageChunkAsset = asset;
      this.pageChunkManifestStamp = stamp;
      this.pageChunkFailure = "";
      if (asset?.name !== previous) this.log("piweb-page-chunk-selected", { previous: previous || null, current: asset?.name || null });
      return asset;
    } catch (error) {
      const reason = normalizeError(error?.message || error);
      if (reason !== this.pageChunkFailure) this.log("piweb-page-chunk-unavailable", { packageRoot: this.piWebPackageRoot, reason });
      this.pageChunkFailure = reason;
      return this.pageChunkAsset && fs.existsSync(this.pageChunkAsset.file) ? this.pageChunkAsset : null;
    }
  }

  async serveCurrentPiWebPageChunk(request, parsedUrl, response) {
    const asset = this.currentPiWebPageChunk();
    if (!asset || parsedUrl.pathname !== `/_next/static/chunks/app/${asset.name}`) return false;
    try {
      // Read once per asset (617 KB); compressed variants are cached with it, as Next would gzip it.
      if (this.pageChunkBody?.name !== asset.name) {
        this.pageChunkBody = { name: asset.name, buffer: await fs.promises.readFile(asset.file), encoded: new Map() };
      }
      const body = this.pageChunkBody.buffer;
      await this.sendBuffer(request, response, 200, {
        "content-type": "application/javascript; charset=utf-8",
        "cache-control": "public, max-age=31536000, immutable",
        "x-content-type-options": "nosniff",
      }, body, { encoded: this.pageChunkBody.encoded, minBytes: 0 });
      if (!this.pageChunkServedNames.has(asset.name)) {
        this.pageChunkServedNames.add(asset.name);
        this.log("piweb-page-chunk-served", { asset: asset.name, bytes: body.length });
      }
    } catch (error) {
      const reason = normalizeError(error?.message || error);
      this.pageChunkBody = null;
      this.log("piweb-page-chunk-serve-error", { asset: asset.name, reason });
      if (!response.headersSent) response.writeHead(503, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      if (!response.writableEnded) response.end(`Pi Web current page chunk unavailable: ${reason}`);
    }
    return true;
  }

  // settings.json is re-read only when its mtime/size changes (async stat, at most every 2 s).
  async composerPreferences() {
    const now = Date.now();
    const cached = this.preferenceCache;
    if (cached && now - cached.checkedAt < 2_000) return cached;
    const settingsFile = path.join(this.dataRoot, ".pi", "agent", "settings.json");
    let stamp = "missing";
    try {
      const stat = await fs.promises.stat(settingsFile);
      stamp = `${stat.mtimeMs}:${stat.size}`;
      if (cached?.stamp === stamp) { cached.checkedAt = now; return cached; }
      const settings = JSON.parse(await fs.promises.readFile(settingsFile, "utf8"));
      const provider = String(settings.defaultProvider || "");
      const modelId = String(settings.defaultModel || "");
      if (!provider || !modelId) throw new Error("default model is missing");
      const levels = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
      const configured = settings.modelThinkingLevels?.[`${provider}/${modelId}`] ?? settings.defaultThinkingLevel ?? "medium";
      this.preferenceCache = { stamp, checkedAt: now, provider, modelId, thinking: levels.has(configured) ? configured : "medium", error: "" };
    } catch (error) {
      const reason = normalizeError(error?.message || error);
      if (cached?.error !== reason) this.log("composer-preference-bootstrap-skipped", { reason });
      this.preferenceCache = { stamp, checkedAt: now, error: reason };
    }
    return this.preferenceCache;
  }

  async composerPreferenceBootstrap(nonceAttribute = "") {
    const preferences = await this.composerPreferences();
    if (preferences.error) return "";
    const model = JSON.stringify({ provider: preferences.provider, modelId: preferences.modelId }).replace(/</gu, "\\u003c");
    return `<script${nonceAttribute}>try{localStorage.getItem("pi-last-model")||localStorage.setItem("pi-last-model",${JSON.stringify(model)});localStorage.getItem("pi-last-thinking-level")||localStorage.setItem("pi-last-thinking-level",${JSON.stringify(preferences.thinking)})}catch(e){console.error("[pi-web] composer preference bootstrap failed:",e)}</script>`;
  }

  async handleHtmlProxy(request, response) {
    const [upstreamResult] = await Promise.all([this.fetchBufferedUpstream(request), this.refreshArchiveUi()]);
    const contentType = String(upstreamResult.headers["content-type"] || "");
    if (upstreamResult.status >= 400 || !contentType.toLowerCase().includes("text/html")) {
      this.writeBuffered(response, upstreamResult);
      return;
    }
    let html = upstreamResult.body.toString("utf8");
    const currentPageChunk = this.currentPiWebPageChunk();
    const rewrite = rewritePiWebPageChunkReferences(html, currentPageChunk);
    html = rewrite.html;
    if (rewrite.replacements > 0 && currentPageChunk) {
      const key = `${rewrite.staleNames.join(",")}=>${currentPageChunk.name}`;
      if (!this.pageChunkRewriteKeys.has(key)) {
        this.pageChunkRewriteKeys.add(key);
        this.log("piweb-page-chunk-rewritten", { stale: rewrite.staleNames, current: currentPageChunk.name, replacements: rewrite.replacements });
      }
    }
    if (!/\/__pi_archive_ui(?:\.[0-9a-f]+)?\.js/u.test(html)) {
      const nonce = /<script\b[^>]*\bnonce=["']([^"']+)["']/iu.exec(html)?.[1];
      const nonceAttribute = nonce ? ` nonce="${nonce.replace(/["&<>]/gu, "")}"` : "";
      const preferences = await this.composerPreferenceBootstrap(nonceAttribute);
      // Stays a synchronous script at the top of <head>: its fetch wrappers (archive view, TIER)
      // must be installed before Next issues its first /api/sessions. The hashed URL is immutable,
      // so a repeat load costs no network and keeps V8's code cache.
      const tag = preferences + `<script src="${this.archiveUi.path}" data-pi-session-archive-bootstrap="${PIWEB_ARCHIVE_VERSION}"${nonceAttribute}></script>`;
      html = /<head\b[^>]*>/iu.test(html) ? html.replace(/<head\b[^>]*>/iu, (head) => head + tag) : tag + html;
    }
    const body = Buffer.from(html);
    const etag = `W/"pi-${sha1(body).slice(0, 20)}"`;
    const headers = { ...upstreamResult.headers, "cache-control": "private, no-cache", etag };
    delete headers["content-length"];
    delete headers["content-md5"];
    if (request.headers["if-none-match"] === etag) {
      for (const name of ["content-type", "content-encoding", "transfer-encoding"]) delete headers[name];
      response.writeHead(304, headers);
      response.end();
      return;
    }
    await this.sendBuffer(request, response, upstreamResult.status, headers, body);
  }

  loadBootstrapSessionList() {
    if (this.bootstrapSessionListChecked) return this.bootstrapSessionList;
    this.bootstrapSessionListChecked = true;
    if (!fs.existsSync(this.sessionListCacheFile)) return null;
    try {
      const cached = JSON.parse(fs.readFileSync(this.sessionListCacheFile, "utf8"));
      if (cached?.version !== 1 || !Array.isArray(cached?.body?.sessions)) throw new Error("unsupported cache schema");
      this.bootstrapSessionList = cached.body;
      this.sessionCatalogue = cached.body.sessions;
      this.sessionReads?.setCatalogue(cached.body.sessions);
      this.sessionCatalogueAt = Number(cached.savedAtMs) || 0;
      if (Array.isArray(cached.body.runningSessionIds)) this.runningIds = new Set(cached.body.runningSessionIds.map(String));
      return this.bootstrapSessionList;
    } catch (error) {
      this.log("session-list-bootstrap-cache-miss", { reason: normalizeError(error?.message || error) });
      return null;
    }
  }

  // Startup snapshot of the full catalogue. Written off the request path: at most once per
  // persist delay, only when the upstream bytes changed, asynchronously (tmp file + rename).
  // The upstream JSON is embedded as is, so writing never re-serializes 831 KB.
  scheduleSessionListPersist(body, raw = null) {
    this.sessionListPersistPending = { body, raw, savedAtMs: this.now() };
    if (this.sessionListPersistTimer || this.closed) return;
    this.sessionListPersistTimer = setTimeout(() => {
      this.sessionListPersistTimer = null;
      void this.flushSessionListPersist();
    }, this.sessionListPersistDelayMs);
    this.sessionListPersistTimer.unref?.();
  }

  async flushSessionListPersist() {
    if (this.sessionListPersistRunning) await this.sessionListPersistRunning;
    const pending = this.sessionListPersistPending;
    this.sessionListPersistPending = null;
    if (!pending) return;
    if (pending.raw && this.sessionListPersistedRaw?.equals(pending.raw)) return;
    this.sessionListPersistRunning = (async () => {
      const temporary = `${this.sessionListCacheFile}.tmp-${process.pid}-${crypto.randomUUID()}`;
      try {
        const payload = pending.raw
          ? Buffer.concat([Buffer.from(`{"version":1,"savedAtMs":${Number(pending.savedAtMs) || 0},"body":`), pending.raw, Buffer.from("}")])
          : Buffer.from(JSON.stringify({ version: 1, savedAtMs: pending.savedAtMs, body: pending.body }));
        await fs.promises.mkdir(path.dirname(this.sessionListCacheFile), { recursive: true });
        await fs.promises.writeFile(temporary, payload, { flag: "wx" });
        await fs.promises.rename(temporary, this.sessionListCacheFile);
        this.sessionListPersistedRaw = pending.raw;
      } catch (error) {
        this.log("session-list-bootstrap-cache-write-failed", { reason: normalizeError(error?.message || error) });
        await fs.promises.rm(temporary, { force: true }).catch(() => {});
      } finally {
        this.sessionListPersistRunning = null;
      }
    })();
    await this.sessionListPersistRunning;
  }

  testSessionPolicy() {
    const file = path.join(this.agentDir, "recent-test-sessions.json");
    let stamp = "missing";
    try {
      const stat = fs.statSync(file);
      stamp = `${stat.mtimeMs}:${stat.size}`;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    if (this.testSessionPolicyCache?.stamp === stamp) return this.testSessionPolicyCache;
    const policy = { stamp, ids: readTestIds(this.agentDir) };
    this.testSessionPolicyCache = policy;
    return policy;
  }

  // Parsed list + archive partition for one upstream body. Identical bytes with unchanged
  // archive/test-policy state reuse the previous result (no parse, partition or stringify).
  sessionListEntry(kind, raw, parsed = null) {
    const archive = this.archiveStore.cached();
    const testPolicy = this.testSessionPolicy();
    const previous = this.sessionListMemo[kind];
    if (previous && raw && previous.raw?.equals(raw)) {
      if (previous.archive === archive && previous.testPolicyStamp === testPolicy.stamp) { previous.reused += 1; return previous; }
      parsed = previous.sourceBody;
    }
    const sourceBody = parsed ?? JSON.parse(raw.toString("utf8"));
    if (!Array.isArray(sourceBody?.sessions)) return null;
    const excluded = excludedTestIds(sourceBody.sessions, testPolicy.ids);
    const sessions = sourceBody.sessions.filter((session) => !excluded.has(session.id));
    const runningSessionIds = Array.isArray(sourceBody.runningSessionIds)
      ? sourceBody.runningSessionIds.filter((id) => !excluded.has(id))
      : sourceBody.runningSessionIds;
    const changed = sessions.length !== sourceBody.sessions.length
      || (Array.isArray(sourceBody.runningSessionIds) && runningSessionIds.length !== sourceBody.runningSessionIds.length);
    const body = changed ? { ...sourceBody, sessions, runningSessionIds } : sourceBody;
    const persistRaw = raw ? (changed ? Buffer.from(JSON.stringify(body)) : raw) : null;
    const partition = this.archiveStore.partition(body.sessions);
    const entry = {
      raw, persistRaw, sourceBody, body, archive, testPolicyStamp: testPolicy.stamp, partition, reused: 0, views: new Map(),
      archivedCount: new Set(partition.archived.map((session) => String(session.archiveGroupId || session.id))).size,
    };
    this.sessionListMemo[kind] = entry;
    return entry;
  }

  sessionListView(entry, parsedUrl) {
    const view = parsedUrl.searchParams.get("archiveView") === "archived" ? "archived" : "active";
    let cached = entry.views.get(view);
    if (!cached) {
      const value = {
        ...entry.body,
        sessions: view === "archived" ? entry.partition.archived : entry.partition.active,
        archive: {
          view,
          activeCount: entry.partition.active.length,
          archivedCount: entry.archivedCount,
          archivedSessionCount: entry.partition.archived.length,
          version: PIWEB_ARCHIVE_VERSION,
        },
      };
      cached = { buffer: Buffer.from(JSON.stringify(value)), encoded: new Map() };
      entry.views.set(view, cached);
    }
    return cached;
  }

  acceptFreshSessionList(body, raw = null) {
    this.sessionCatalogue = body.sessions;
    this.sessionReads?.setCatalogue(body.sessions);
    this.sessionCatalogueAt = this.now();
    if (Array.isArray(body.runningSessionIds)) this.runningIds = new Set(body.runningSessionIds.map(String));
    this.scheduleSessionListPersist(body, raw);
    this.scheduleSessionReadWarm();
  }

  // Warm at most every 30 s, from the newest catalogue, active (non-archived) idle sessions only.
  scheduleSessionReadWarm(force = false) {
    if (!this.sessionReads?.enabled || this.closed) return;
    const now = this.now();
    if (!force && now - this.sessionReadWarmAt < 30_000) return;
    this.sessionReadWarmAt = now;
    this.sessionReads.scheduleWarm(() => ({
      sessions: this.archiveStore.partition(this.sessionCatalogue).active,
      runningIds: new Set([...this.runningIds, ...this.readRunning.ids]),
    }));
  }

  // Running sessions stay on pi-web (their state is in its memory). A probe answers in a few ms; when
  // pi-web is busy the last known set is used rather than waiting behind it.
  async runningForRead(maxWaitMs = 200) {
    const state = this.readRunning;
    if (this.now() - state.at < 500) return state.ids;
    if (!state.probe) {
      state.probe = this.fetchRunning()
        .then((ids) => { state.ids = ids; state.at = this.now(); this.runningIds = ids; })
        .catch(() => {})
        .finally(() => { state.probe = null; });
    }
    let timer;
    await Promise.race([state.probe, new Promise((resolve) => { timer = setTimeout(resolve, maxWaitMs); })]);
    clearTimeout(timer);
    return new Set([...state.ids, ...this.runningIds]);
  }

  async handleSessionRead(request, response, parsedUrl, match) {
    let id;
    try { id = decodeURIComponent(match.encodedId); } catch { return this.streamProxy(request, response); }
    const running = await this.runningForRead();
    if (running.has(id)) return this.streamProxy(request, response);
    let result = null;
    try { result = await this.sessionReads.read(match.route, id, parsedUrl.searchParams); }
    catch (error) { this.log("session-read-offload-error", { route: match.route, id, reason: normalizeError(error?.message || error) }); }
    if (!result) {
      this.sessionReads.stats.fallback += 1;
      return this.streamProxy(request, response);
    }
    if (response.destroyed) return;
    const headers = { ...result.headers, "cache-control": "no-store", "x-pi-session-read": result.source };
    if (result.headers.etag && String(request.headers["if-none-match"] || "").split(",").map((tag) => tag.trim()).includes(result.headers.etag)) {
      response.writeHead(304, headers);
      response.end();
      return;
    }
    await this.sendBuffer(request, response, result.status, headers, result.body, { encoded: result.encoded });
  }

  refreshSessionListInBackground() {
    if (this.sessionListRefreshPromise) return;
    const startedAt = this.now();
    this.sessionListRefreshPromise = this.fetch(`http://127.0.0.1:${this.webPort}/api/sessions`, {
      cache: "no-store",
      signal: timeoutSignal(15000),
    }).then(async (upstream) => {
      const raw = Buffer.from(await upstream.arrayBuffer());
      const body = JSON.parse(raw.toString("utf8"));
      if (!upstream.ok || !Array.isArray(body?.sessions)) throw new Error(`sessions HTTP ${upstream.status}`);
      const entry = this.sessionListEntry("full", raw, body);
      if (!entry) throw new Error("sessions response has no catalogue");
      this.acceptFreshSessionList(entry.body, entry.persistRaw || raw);
      // Seeded above: the page's next plain list request with the same bytes reuses this entry.
      this.log("session-list-bootstrap-refreshed", { elapsedMs: Math.max(0, this.now() - startedAt), count: body.sessions.length });
    }).catch((error) => {
      this.log("session-list-bootstrap-refresh-failed", { reason: normalizeError(error?.message || error) });
    }).finally(() => { this.sessionListRefreshPromise = null; });
  }

  async sendSessionList(request, response, status, baseHeaders, entry, parsedUrl, source) {
    const view = this.sessionListView(entry, parsedUrl);
    const headers = { ...baseHeaders };
    for (const name of ["content-length", "content-encoding", "transfer-encoding", "etag", "content-md5"]) delete headers[name];
    Object.assign(headers, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-pi-session-list": source,
      // The page reads the archived-conversation count here instead of parsing the list a second time.
      "x-pi-archived-count": String(entry.archivedCount),
    });
    await this.sendBuffer(request, response, status, headers, view.buffer, { encoded: view.encoded });
  }

  async handleSessionList(request, response, parsedUrl) {
    const force = parsedUrl.searchParams.get("force") === "1";
    const summary = parsedUrl.searchParams.get("summary") === "1";
    const bootstrap = !force && !this.bootstrapSessionListServed ? this.loadBootstrapSessionList() : null;
    if (bootstrap) {
      this.bootstrapSessionListServed = true;
      const entry = this.sessionListEntry("bootstrap", null, bootstrap);
      await this.sendSessionList(request, response, 200, {}, entry, parsedUrl, "bootstrap-cache");
      this.log("session-list-bootstrap-served", { ageMs: this.sessionCatalogueAt ? Math.max(0, this.now() - this.sessionCatalogueAt) : null, count: bootstrap.sessions.length });
      this.refreshSessionListInBackground();
      return;
    }

    const upstreamResult = await this.fetchBufferedUpstream(request);
    if (upstreamResult.status >= 400) { this.writeBuffered(response, upstreamResult); return; }
    let entry;
    try { entry = this.sessionListEntry(summary ? "summary" : "full", upstreamResult.body); }
    catch { this.writeBuffered(response, upstreamResult); return; }
    if (!entry) { this.writeBuffered(response, upstreamResult); return; }
    // summary=1 rows are placeholders (detailsPending): they must not become the archive
    // catalogue or overwrite the persisted startup snapshot.
    if (!summary) this.acceptFreshSessionList(entry.body, entry.persistRaw || upstreamResult.body);
    else this.sessionReads?.setCatalogue(entry.body.sessions); // placeholder rows still carry the session file path
    await this.sendSessionList(request, response, upstreamResult.status, upstreamResult.headers, entry, parsedUrl, entry.reused ? "fresh-reused" : "fresh");
  }

  async fetchSessionCatalogue() {
    const response = await this.fetch(`http://127.0.0.1:${this.webPort}/api/sessions?force=1`, {
      cache: "no-store",
      signal: timeoutSignal(10000),
    });
    if (!response.ok) throw new Error(`sessions HTTP ${response.status}`);
    const body = await response.json();
    if (!Array.isArray(body?.sessions)) throw new Error("sessions response has no catalogue");
    this.sessionCatalogue = body.sessions;
    this.sessionReads?.setCatalogue(body.sessions);
    this.sessionCatalogueAt = this.now();
    return body.sessions;
  }

  sessionFamily(catalogue, rootId) {
    const familyIds = new Set([String(rootId)]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const session of catalogue) {
        const id = String(session?.id || "");
        const parentId = String(session?.relation?.parentSessionId || "");
        if (session?.relation?.kind === "subagent" && parentId && familyIds.has(parentId) && !familyIds.has(id)) {
          familyIds.add(id);
          changed = true;
        }
      }
    }
    return catalogue.filter((session) => familyIds.has(String(session?.id || "")));
  }

  async fetchRunning() {
    const response = await this.fetch(`http://127.0.0.1:${this.webPort}/api/agent/running`, {
      cache: "no-store",
      signal: timeoutSignal(5000),
    });
    if (!response.ok) throw new Error(`running HTTP ${response.status}`);
    const body = await response.json();
    return new Set(Array.isArray(body?.runningSessionIds) ? body.runningSessionIds.map(String) : []);
  }

  async runningSessionsForArchive(maxWaitMs = 120) {
    const cached = new Set(this.runningIds);
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve({ timeout: true }), maxWaitMs); });
    const probe = this.fetchRunning().then((value) => ({ value }), (error) => ({ error }));
    const result = await Promise.race([probe, timeout]);
    clearTimeout(timer);
    if (result?.value instanceof Set) {
      this.runningIds = result.value;
      return result.value;
    }
    this.log("session-archive-running-cache", {
      reason: result?.timeout ? "probe-timeout" : normalizeError(result?.error?.message || result?.error || "probe-failed"),
      count: cached.size,
    });
    return cached;
  }

  async handleArchiveMutation(request, response, action, encodedId) {
    if (!this.mutationOriginAllowed(request)) {
      this.log("session-archive-rejected", { action, reason: "cross-origin mutation" });
      this.jsonResponse(response, 403, { error: "cross-origin session archive mutation rejected" });
      return;
    }
    let sessionId;
    try { sessionId = decodeURIComponent(encodedId); }
    catch {
      this.log("session-archive-rejected", { action, reason: "invalid session id encoding" });
      this.jsonResponse(response, 400, { error: "invalid session id encoding" });
      return;
    }
    this.log("session-archive-request", { action, sessionId });
    if (action === "restore") {
      try {
        const result = this.archiveStore.restore(sessionId);
        if (result.restored) this.log("session-restored", { sessionId, sessionIds: result.sessionIds });
        this.jsonResponse(response, 200, { ok: true, restored: result.restored, preserved: true, sessionId, sessionIds: result.sessionIds });
      } catch (error) {
        const message = String(error?.message || error);
        this.log("session-archive-failed", { action, sessionId, status: 500, error: message });
        this.jsonResponse(response, 500, { error: message });
      }
      return;
    }
    try {
      let catalogue = this.sessionCatalogue;
      let catalogueSource = "ui-cache";
      let target = catalogue.find((session) => String(session?.id || "") === sessionId);
      if (!target) {
        catalogue = await this.fetchSessionCatalogue();
        catalogueSource = "forced-refresh";
        target = catalogue.find((session) => String(session?.id || "") === sessionId);
      }
      this.log("session-archive-catalogue", {
        action,
        sessionId,
        source: catalogueSource,
        ageMs: this.sessionCatalogueAt ? Math.max(0, this.now() - this.sessionCatalogueAt) : null,
        count: catalogue.length,
      });
      const running = await this.runningSessionsForArchive();
      if (!target) {
        this.log("session-archive-failed", { action, sessionId, status: 404, error: "Session not found" });
        this.jsonResponse(response, 404, { error: "Session not found" });
        return;
      }
      const family = this.sessionFamily(catalogue, sessionId);
      const runningFamily = family.map((session) => String(session.id)).filter((id) => running.has(id));
      if (runningFamily.length) {
        const message = `Session is running and cannot be archived: ${runningFamily.join(", ")}`;
        this.log("session-archive-failed", { action, sessionId, status: 409, error: message });
        this.jsonResponse(response, 409, { error: message });
        return;
      }
      const result = this.archiveStore.archiveMany(family, sessionId);
      if (result.created) this.log("session-archived", { sessionId, sessionIds: result.records.map((record) => record.id), preserved: true });
      this.jsonResponse(response, 200, {
        ok: true,
        archived: true,
        created: result.created,
        preserved: true,
        sessionId,
        sessionIds: result.records.map((record) => record.id),
        archivedAt: result.records[0]?.archivedAt || "",
      });
    } catch (error) {
      const message = String(error?.message || error);
      const status = /requires|outside|does not exist|does not match|not a Pi JSONL/u.test(message) ? 409 : 500;
      this.log("session-archive-failed", { action, sessionId, status, error: message });
      this.jsonResponse(response, status, { error: message });
    }
  }

  /**
   * Conversations (a root plus its subagent children) whose newest activity is older than `days`
   * and that can be archived right now. A family with a running member, one the page has open,
   * or one with an unreadable date is left alone; each skip is counted so nothing is silent.
   */
  archiveOlderPlan(catalogue, activeSessions, { days, running, keep }) {
    return planArchive(catalogue, activeSessions, { days, running, keep, now: this.now() });
  }

  async handleArchiveOlder(request, response) {
    if (!this.mutationOriginAllowed(request)) {
      this.log("session-archive-older-rejected", { reason: "cross-origin mutation" });
      this.jsonResponse(response, 403, { ok: false, error: "cross-origin session archive mutation rejected" });
      return;
    }
    let days;
    let keep;
    try {
      const body = await this.readControlJson(request, 8192);
      days = Number(body?.days);
      keep = new Set((Array.isArray(body?.keep) ? body.keep : []).map(String));
    } catch (error) {
      this.log("session-archive-older-rejected", { reason: normalizeError(error?.message || error) });
      this.jsonResponse(response, 400, { ok: false, error: "invalid archive request" });
      return;
    }
    if (!Number.isInteger(days) || days < 1 || days > ARCHIVE_OLDER_MAX_DAYS) {
      this.log("session-archive-older-rejected", { reason: "invalid days", days });
      this.jsonResponse(response, 400, { ok: false, error: "days must be an integer from 1 to " + ARCHIVE_OLDER_MAX_DAYS });
      return;
    }
    try {
      const catalogue = await this.fetchSessionCatalogue();
      const running = await this.runningSessionsForArchive(2000);
      const plan = this.archiveOlderPlan(catalogue, this.archiveStore.partition(catalogue).active, { days, running, keep });
      let groupCount = 0;
      let sessionCount = 0;
      const failures = [];
      for (const family of plan.families) {
        try {
          const result = this.archiveStore.archiveMany(family.members, family.rootId);
          if (result.created) { groupCount += 1; sessionCount += result.createdCount; }
        } catch (error) {
          const message = normalizeError(error?.message || error);
          failures.push({ sessionId: family.rootId, error: message });
          this.log("session-archive-older-item-failed", { sessionId: family.rootId, error: message });
        }
      }
      this.log("session-archive-older", { days, groupCount, sessionCount, skipped: plan.skipped, failed: failures.length });
      this.jsonResponse(response, 200, {
        ok: true,
        days,
        groupCount,
        sessionCount,
        skippedRunning: plan.skipped.running,
        skippedKept: plan.skipped.kept,
        skippedUnknownAge: plan.skipped.unknownAge,
        failed: failures.length,
        failures: failures.slice(0, 5),
      });
    } catch (error) {
      const message = normalizeError(error?.message || error);
      this.log("session-archive-older-failed", { days, error: message });
      this.jsonResponse(response, 500, { ok: false, error: message });
    }
  }

  async handlePublicProxy(request, response) {
    const parsedUrl = new URL(request.url || "/", "http://127.0.0.1");
    if (request.method === "GET" && parsedUrl.pathname === "/__pi_deepai_usage") {
      const usage = await readDeepAIUsage(this.agentDir);
      return this.jsonResponse(response, 200, usage, { "Cache-Control": "no-store" });
    }
    if (request.method === "GET" && PIWEB_ARCHIVE_UI_PATH_RE.test(parsedUrl.pathname)) return this.serveArchiveUi(request, response, parsedUrl);
    if (request.method === "POST" && parsedUrl.pathname === PIWEB_UI_EVENT_PATH) return this.handleUiEvent(request, response);
    if (request.method === "GET" && parsedUrl.pathname === PIWEB_ACCOUNT_USAGE_PATH) return this.handleAccountUsageProxy(response, parsedUrl);
    if (request.method === "POST" && parsedUrl.pathname === PIWEB_ARCHIVE_OLDER_PATH) return this.handleArchiveOlder(request, response);
    if (request.method === "POST" && parsedUrl.pathname === PIWEB_ACCOUNT_AUTO_RESET_PATH) return this.handleAccountAutoReset(request, response);
    if (request.method === "POST" && parsedUrl.pathname === PIWEB_ACCOUNT_SELECT_PATH) return this.handleAccountSelectProxy(request, response);
    if (parsedUrl.pathname === PIWEB_ACCOUNT_LOGIN_PATH) {
      if (request.method !== "POST") return this.jsonResponse(response, 405, { ok: false, error: "POST required" }, { Allow: "POST" });
      return this.handleAccountLogin(request, response);
    }
    if (request.method === "GET" && parsedUrl.pathname.startsWith("/_next/static/chunks/app/page-") && await this.serveCurrentPiWebPageChunk(request, parsedUrl, response)) return;
    if (request.method === "GET" && parsedUrl.pathname === "/api/sessions") return this.handleSessionList(request, response, parsedUrl);

    const explicitArchive = /^\/api\/sessions\/([^/]+)\/(archive|restore)$/u.exec(parsedUrl.pathname);
    const legacyArchive = /^\/api\/sessions\/([^/]+)$/u.exec(parsedUrl.pathname);
    if (request.method === "POST" && explicitArchive) return this.handleArchiveMutation(request, response, explicitArchive[2], explicitArchive[1]);
    if (request.method === "DELETE" && legacyArchive) return this.handleArchiveMutation(request, response, "archive", legacyArchive[1]);
    const sessionRead = this.sessionReads?.enabled ? matchSessionRead(request.method, parsedUrl.pathname) : null;
    if (sessionRead) return this.handleSessionRead(request, response, parsedUrl, sessionRead);

    const acceptsHtml = String(request.headers.accept || "").toLowerCase().includes("text/html");
    if (request.method === "GET" && !parsedUrl.pathname.startsWith("/api/") && !parsedUrl.pathname.startsWith("/_next/") && (parsedUrl.pathname === "/" || acceptsHtml)) {
      return this.handleHtmlProxy(request, response);
    }

    // 关键边界：agent prompt/abort/events 与其它 API 全部不解析、不缓冲、不持久化。
    this.streamProxy(request, response);
  }

  health() {
    return {
      ok: true,
      version: PIWEB_UI_PROXY_VERSION,
      publicWebPort: this.publicWebPort,
      upstreamWebPort: this.webPort,
      archiveVersion: PIWEB_ARCHIVE_VERSION,
      accountLogin: true,
      promptCapture: false,
      recoveryDispatch: false,
      goalStateConsumer: false,
      agentRequests: "byte-stream-pass-through",
      sessionReadOffload: this.sessionReads?.enabled ? { ...this.sessionReads.stats } : false,
    };
  }

  async start() {
    if (this.closed) throw new Error("proxy is closed");
    if (this.publicWebPort > 0) {
      this.proxyServer = http.createServer((request, response) => {
        Promise.resolve(this.handlePublicProxy(request, response)).catch((error) => {
          this.log("public-proxy-error", { path: request.url || "", reason: normalizeError(error?.message || error) });
          if (!response.headersSent) response.writeHead(502, { "content-type": "application/json" });
          if (!response.destroyed) response.end(JSON.stringify({ error: "Pi Web UI proxy failed" }));
        });
      });
      await new Promise((resolve, reject) => {
        this.proxyServer.once("error", reject);
        this.proxyServer.listen(this.publicWebPort, "127.0.0.1", resolve);
      });
    }

    this.server = http.createServer((request, response) => {
      if (request.method === "GET" && (request.url === "/health" || request.url === "/")) {
        this.jsonResponse(response, 200, this.health());
        return;
      }
      this.jsonResponse(response, 404, { error: "not found" });
    });
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.healthPort, "127.0.0.1", resolve);
    });
    this.log("started", this.health());
    if (this.sessionReads?.enabled) {
      // Reader ready before the first click (module load ~0.5 s); warm from the persisted catalogue.
      this.sessionReads.reader.start().catch(() => {});
      this.loadBootstrapSessionList();
      const warmTimer = setTimeout(() => this.scheduleSessionReadWarm(true), 3_000);
      warmTimer.unref?.();
    }
    return this.health();
  }

  async close() {
    this.closed = true;
    this.accountLogin.close();
    this.sessionReads?.close();
    const closeServer = (server) => new Promise((resolve) => {
      if (!server?.listening) return resolve();
      server.close(() => resolve());
    });
    clearTimeout(this.sessionListPersistTimer);
    this.sessionListPersistTimer = null;
    await this.flushSessionListPersist().catch(() => {});
    await Promise.all([closeServer(this.proxyServer), closeServer(this.server)]);
    this.log("stopped");
  }
}

export async function piWebUiProxyMain() {
  const proxy = new PiWebUiProxy();
  await proxy.start();
  const stop = async () => { await proxy.close(); process.exit(0); };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

export function isDirectRun(argvPath, moduleUrl) {
  if (!argvPath) return false;
  try { return pathKey(fs.realpathSync(argvPath)) === pathKey(fs.realpathSync(fileURLToPath(moduleUrl))); }
  catch { return pathKey(argvPath) === pathKey(fileURLToPath(moduleUrl)); }
}

if (isDirectRun(process.argv[1], import.meta.url)) {
  piWebUiProxyMain().catch((error) => {
    console.error(`[piweb-ui-proxy] fatal: ${normalizeError(error?.stack || error)}`);
    process.exit(1);
  });
}
