import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDetailsCache, runLiveAdapter, supportsLiveAdapter } from "./adapters.mjs";
import { buildLocalSnapshot, formatExportCsv, formatExportMarkdown, mergeRemoteSnapshots } from "./aggregator.mjs";
import { loadMagpieState, readPluginAuthMap, resolveMagpieDir } from "./magpie-store.mjs";
import { createPrefsStore } from "./prefs.mjs";

export { resolveMagpieDir };

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(HERE, "../ui");
const PKG = JSON.parse(fs.readFileSync(path.resolve(HERE, "../package.json"), "utf8"));

export const DEFAULT_PORT = 3477;
const REMOTE_TIMEOUT_MS = 5_000;
const REMOTE_CACHE_TTL_MS = 30_000;
const MAX_REFRESH_CONCURRENCY = 3;
const AUTO_SYNC_COOLDOWN_MS = 5_000;
const ACTIVE_VIEWER_SYNC_INTERVAL_MS = 10_000;
const LIVE_SNAPSHOT_WAIT_MS = 4_000;
const WATCH_DEBOUNCE_MS = 350;
const WATCHED_FILES = new Set(["quotas.json", "logins.json", "credits-daily.json", "providers.json"]);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".md": "text/markdown; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
};

const STATIC_FILES = new Set(["index.html", "style.css", "app.js"]);

function readBodyJson(req, limitBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(Object.assign(new Error("request body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error("invalid JSON body"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  const body = Buffer.from(JSON.stringify(data), "utf8");
  res.writeHead(status, {
    "content-type": MIME[".json"],
    "content-length": body.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function next() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  }
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, () => next());
  await Promise.all(runners);
  return results;
}

export function createRuntime({
  magpieDir = resolveMagpieDir(),
  dataDir = path.join(magpieDir, "usage-reminder"),
  uiDir = UI_DIR,
  fetchImpl = fetch,
  nowFn = () => Date.now(),
  autoSyncCooldownMs = AUTO_SYNC_COOLDOWN_MS,
  activeSyncIntervalMs = ACTIVE_VIEWER_SYNC_INTERVAL_MS,
  enableWatch = true,
} = {}) {
  const prefsStore = createPrefsStore(dataDir);
  const detailsCache = createDetailsCache(dataDir, nowFn);
  const inFlightRefresh = new Map(); // accountKey -> Promise
  const lastAutoSyncAt = new Map(); // accountKey -> timestamp ms
  const remoteCache = new Map(); // nodeId -> { at, result }
  const sseClients = new Set(); // http.ServerResponse
  let closed = false;
  let watcher = null;
  let watchTimer = null;
  let activeSyncTimer = null;

  function broadcastEvent(reason = "update") {
    if (closed || sseClients.size === 0) return;
    const payload = `event: change\ndata: ${JSON.stringify({ reason, at: nowFn() })}\n\n`;
    for (const client of [...sseClients]) {
      try {
        client.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  function buildLocal(prefs = prefsStore.read()) {
    const state = loadMagpieState(magpieDir);
    const authMap = readPluginAuthMap(magpieDir);
    const authKeys = new Set(Object.keys(authMap));
    return buildLocalSnapshot({
      state,
      detailsCache: detailsCache.getAll(),
      authKeys,
      prefs,
      now: nowFn(),
    });
  }

  async function fetchRemoteNode(node, { force = false } = {}) {
    const cached = remoteCache.get(node.id);
    if (!force && cached && nowFn() - cached.at < REMOTE_CACHE_TTL_MS) {
      return cached.result;
    }
    const endpoint = node.url.endsWith("/api/public-snapshot")
      ? node.url
      : `${node.url.replace(/\/+$/, "")}/api/public-snapshot`;
    try {
      const res = await fetchImpl(endpoint, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = await res.json();
      if (!Array.isArray(payload?.accounts)) throw new Error("响应格式不是有效快照");
      const result = {
        node,
        ok: true,
        accounts: payload.accounts,
        fetchedAt: new Date(nowFn()).toISOString(),
      };
      remoteCache.set(node.id, { at: nowFn(), result });
      return result;
    } catch (err) {
      const result = {
        node,
        ok: false,
        accounts: [],
        error: String(err?.message || err || "连接失败").slice(0, 160),
        fetchedAt: new Date(nowFn()).toISOString(),
      };
      remoteCache.set(node.id, { at: nowFn(), result });
      return result;
    }
  }

  async function buildMerged({ forceRemotes = false } = {}) {
    const prefs = prefsStore.read();
    const local = buildLocal(prefs);
    const enabledRemotes = (prefs.remoteNodes || []).filter((n) => n.enabled !== false);
    if (!enabledRemotes.length) return local;
    const remoteResults = await Promise.all(enabledRemotes.map((n) => fetchRemoteNode(n, { force: forceRemotes })));
    return mergeRemoteSnapshots(local, remoteResults, prefs, nowFn());
  }

  async function refreshSingleAccount(acc) {
    if (!supportsLiveAdapter(acc.provider)) {
      return { key: acc.key, ok: true, skipped: true, reason: "由 Magpie 本地文件自动同步" };
    }
    if (inFlightRefresh.has(acc.key)) {
      return inFlightRefresh.get(acc.key);
    }
    const task = (async () => {
      try {
        lastAutoSyncAt.set(acc.key, nowFn());
        const authMap = readPluginAuthMap(magpieDir);
        const auth = acc.home ? authMap[acc.home] : null;
        if (!auth) {
          return { key: acc.key, ok: false, error: "未在 plugin-auth.json 找到该账号凭据" };
        }
        const detail = await runLiveAdapter(acc.provider, auth, { fetchImpl, now: nowFn() });
        detailsCache.set(acc.key, detail);
        lastAutoSyncAt.set(acc.key, nowFn());
        broadcastEvent("adapter-refreshed");
        return { key: acc.key, ok: true, lots: detail.lots.length, remain: detail.remain };
      } catch (err) {
        return { key: acc.key, ok: false, error: String(err?.message || err || "刷新失败").slice(0, 200) };
      } finally {
        inFlightRefresh.delete(acc.key);
      }
    })();
    inFlightRefresh.set(acc.key, task);
    return task;
  }

  /**
   * Automatically refreshes accounts whose data is missing, reconciled against newer quotas.json,
   * or older than LIVE_DETAIL_TTL_MS, respecting per-account cooldown.
   * Returns a Promise that settles when the triggered refresh batch completes.
   */
  function scheduleAutoSync(snapshot, { force = false } = {}) {
    if (closed) return Promise.resolve();
    const t = nowFn();
    const due = (snapshot?.accounts || []).filter((acc) => {
      if (!acc.canRefresh || acc.hidden || acc.lapsed || !acc.enabled) return false;
      if (!force && !acc.needsSync) return false;
      if (inFlightRefresh.has(acc.key)) return false;
      const prev = lastAutoSyncAt.get(acc.key) || 0;
      return t - prev >= autoSyncCooldownMs;
    });
    if (!due.length) {
      const running = [...inFlightRefresh.values()];
      return running.length ? Promise.allSettled(running) : Promise.resolve();
    }
    for (const acc of due) lastAutoSyncAt.set(acc.key, t);
    return runPool(due, MAX_REFRESH_CONCURRENCY, (acc) => refreshSingleAccount(acc)).catch(() => {});
  }

  function ensureActiveSyncLoop() {
    if (closed || activeSyncTimer || activeSyncIntervalMs <= 0) return;
    activeSyncTimer = setInterval(() => {
      if (closed || sseClients.size === 0) {
        clearInterval(activeSyncTimer);
        activeSyncTimer = null;
        return;
      }
      try {
        const local = buildLocal();
        scheduleAutoSync(local);
      } catch {}
    }, activeSyncIntervalMs);
    activeSyncTimer.unref?.();
  }

  if (enableWatch) {
    try {
      watcher = fs.watch(magpieDir, { persistent: false }, (_eventType, filename) => {
        if (closed) return;
        const name = String(filename || "");
        if (name && !WATCHED_FILES.has(name)) return;
        clearTimeout(watchTimer);
        watchTimer = setTimeout(() => {
          if (closed) return;
          try {
            const local = buildLocal();
            broadcastEvent("quotas-changed");
            scheduleAutoSync(local);
          } catch {}
        }, WATCH_DEBOUNCE_MS);
        watchTimer.unref?.();
      });
      watcher.on("error", () => {});
    } catch {
      // Directory may not exist yet; snapshot polling still triggers auto-sync safely
    }
  }

  async function handle(req, res) {
    try {
      // Required for Magpie sandboxed iframe (opaque Origin: null)
      res.setHeader("Access-Control-Allow-Origin", "*");
      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
        });
        res.end();
        return;
      }

      const u = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = u.pathname;

      if (pathname === "/api/ping") {
        const local = buildLocal();
        return sendJson(res, 200, {
          ok: true,
          name: PKG.name,
          version: PKG.version,
          host: local.node.name,
          pid: process.pid,
        });
      }

      if (pathname === "/api/events" && req.method === "GET") {
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-store",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        });
        res.write(`event: hello\ndata: ${JSON.stringify({ version: PKG.version, at: nowFn() })}\n\n`);
        sseClients.add(res);
        ensureActiveSyncLoop();
        const keepalive = setInterval(() => {
          try {
            res.write(": ping\n\n");
          } catch {
            clearInterval(keepalive);
            sseClients.delete(res);
          }
        }, 25_000);
        keepalive.unref?.();
        req.on("close", () => {
          clearInterval(keepalive);
          sseClients.delete(res);
        });
        return;
      }

      if (pathname === "/api/public-snapshot" && req.method === "GET") {
        const local = buildLocal();
        scheduleAutoSync(local);
        return sendJson(res, 200, local);
      }

      if (pathname === "/api/snapshot" && req.method === "GET") {
        const forceRemotes = u.searchParams.get("forceRemotes") === "1";
        const waitLive = u.searchParams.get("live") === "1";
        let snapshot = await buildMerged({ forceRemotes });
        const syncPromise = scheduleAutoSync(snapshot, { force: waitLive });
        if (waitLive) {
          await Promise.race([
            syncPromise,
            new Promise((resolve) => setTimeout(resolve, LIVE_SNAPSHOT_WAIT_MS)),
          ]);
          snapshot = await buildMerged({ forceRemotes });
        }
        return sendJson(res, 200, {
          ...snapshot,
          prefs: prefsStore.read(),
          version: PKG.version,
        });
      }

      if (pathname === "/api/prefs") {
        if (req.method === "GET") {
          return sendJson(res, 200, { prefs: prefsStore.read() });
        }
        if (req.method === "POST") {
          const body = await readBodyJson(req);
          const prefs = prefsStore.update(body);
          const snapshot = await buildMerged();
          scheduleAutoSync(snapshot);
          return sendJson(res, 200, {
            ok: true,
            prefs,
            snapshot: { ...snapshot, prefs, version: PKG.version },
          });
        }
        return sendJson(res, 405, { error: "method not allowed" });
      }

      if (pathname === "/api/refresh" && req.method === "POST") {
        const body = await readBodyJson(req);
        const prefs = prefsStore.read();
        const local = buildLocal(prefs);

        let targets = [];
        if (body.key) {
          const found = local.accounts.find((a) => a.key === body.key || a.id === body.key);
          if (!found) return sendJson(res, 404, { ok: false, error: `未找到账号 ${body.key}` });
          targets = [found];
        } else if (body.provider) {
          targets = local.accounts.filter((a) => a.provider === body.provider && a.canRefresh && a.enabled && !a.lapsed);
        } else {
          targets = local.accounts.filter((a) => a.canRefresh && a.enabled && !a.lapsed && !a.hidden);
        }

        const results = await runPool(targets, MAX_REFRESH_CONCURRENCY, (acc) => refreshSingleAccount(acc));
        const snapshot = await buildMerged({ forceRemotes: body.includeRemotes !== false });
        return sendJson(res, 200, {
          ok: true,
          results,
          refreshed: results.filter((r) => r.ok && !r.skipped).length,
          failed: results.filter((r) => !r.ok).length,
          snapshot: { ...snapshot, prefs: prefsStore.read(), version: PKG.version },
        });
      }

      if (pathname === "/api/remote-test" && req.method === "POST") {
        const body = await readBodyJson(req);
        const urlStr = String(body?.url || "").trim();
        if (!urlStr) return sendJson(res, 400, { ok: false, error: "请填写节点地址" });
        const result = await fetchRemoteNode({ id: "__probe__", name: "probe", url: urlStr }, { force: true });
        remoteCache.delete("__probe__");
        if (!result.ok) return sendJson(res, 200, { ok: false, error: result.error });
        return sendJson(res, 200, { ok: true, count: result.accounts.length });
      }

      if (pathname === "/api/export" && req.method === "GET") {
        const format = u.searchParams.get("format") || "md";
        const permanentOnly = u.searchParams.get("permanentOnly") === "1";
        const snapshot = await buildMerged();
        if (format === "json") {
          return sendJson(res, 200, snapshot);
        }
        if (format === "csv") {
          const csv = formatExportCsv(snapshot, { permanentOnly });
          const buf = Buffer.from(csv, "utf8");
          res.writeHead(200, {
            "content-type": MIME[".csv"],
            "content-length": buf.length,
            "content-disposition": 'attachment; filename="magpie-usage-reminder.csv"',
            "cache-control": "no-store",
          });
          res.end(buf);
          return;
        }
        const md = formatExportMarkdown(snapshot, { permanentOnly });
        const buf = Buffer.from(md, "utf8");
        res.writeHead(200, {
          "content-type": MIME[".md"],
          "content-length": buf.length,
          "cache-control": "no-store",
        });
        res.end(buf);
        return;
      }

      // Static UI assets (strict allowlist)
      if (req.method === "GET" || req.method === "HEAD") {
        const rel = pathname === "/" || pathname === "" ? "index.html" : pathname.replace(/^\/+/, "");
        if (STATIC_FILES.has(rel)) {
          const full = path.join(uiDir, rel);
          let body = fs.readFileSync(full);
          const ext = path.extname(rel).toLowerCase();
          if (rel === "index.html") {
            const v = encodeURIComponent(PKG.version);
            const html = body
              .toString("utf8")
              .replace("<html ", `<html data-ui-version="${PKG.version}" `)
              .replace('href="style.css"', `href="style.css?v=${v}"`)
              .replace('src="app.js"', `src="app.js?v=${v}"`);
            body = Buffer.from(html, "utf8");
          }
          res.writeHead(200, {
            "content-type": MIME[ext] || "application/octet-stream",
            "content-length": body.length,
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          });
          res.end(req.method === "HEAD" ? undefined : body);
          return;
        }
      }

      sendJson(res, 404, { error: "not found" });
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 500;
      if (!res.headersSent) {
        sendJson(res, status, { error: String(err?.message || "internal error").slice(0, 200) });
      } else {
        res.end();
      }
    }
  }

  function close() {
    closed = true;
    clearTimeout(watchTimer);
    clearInterval(activeSyncTimer);
    activeSyncTimer = null;
    try {
      watcher?.close();
    } catch {}
    for (const client of [...sseClients]) {
      try {
        client.end();
      } catch {}
    }
    sseClients.clear();
  }

  return { handle, close };
}

export function createHandler(opts = {}) {
  return createRuntime({ ...opts, enableWatch: false }).handle;
}

export async function startServer({
  port = DEFAULT_PORT,
  magpieDir = resolveMagpieDir(),
  dataDir = path.join(magpieDir, "usage-reminder"),
  uiDir = UI_DIR,
  fetchImpl = fetch,
  nowFn = () => Date.now(),
  autoSyncCooldownMs = AUTO_SYNC_COOLDOWN_MS,
  activeSyncIntervalMs = ACTIVE_VIEWER_SYNC_INTERVAL_MS,
  enableWatch = true,
} = {}) {
  const runtime = createRuntime({
    magpieDir,
    dataDir,
    uiDir,
    fetchImpl,
    nowFn,
    autoSyncCooldownMs,
    activeSyncIntervalMs,
    enableWatch,
  });
  const server = http.createServer(runtime.handle);

  await new Promise((resolve, reject) => {
    const onErr = (err) => {
      server.off("listening", onOk);
      reject(err);
    };
    const onOk = () => {
      server.off("error", onErr);
      resolve();
    };
    server.once("error", onErr);
    server.once("listening", onOk);
    server.listen(port, "127.0.0.1");
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  return {
    port: actualPort,
    server,
    close: () => {
      runtime.close();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
